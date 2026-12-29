import { ConflictException, ForbiddenException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { UsuarioSesion } from '../auth/alcance';
import { ACCIONES_VALIDACION, alcanza, type Aviso } from '../auth/ambito';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { HistorialAppService, type Clase, type Fila } from './historial-app.service';
import { PanicoAppService } from './panico-app.service';
import { ReportesAppService } from './reportes-app.service';

/** Un corte de red o recargar la página no hace perder el caso. */
const GRACIA_MS = Number(process.env.TURNO_GRACIA_MS ?? 15_000);

interface Turno {
  clase: Clase;
  id: number;
  usuarioId: number;
  por: string;
  /** Vence si la pantalla, sin conexión en vivo, deja de renovarlo */
  vence?: NodeJS.Timeout;
  /** Pestañas de esa persona que lo tienen abierto */
  sockets: Set<string>;
  aviso: Aviso;
  espera?: NodeJS.Timeout;
}

/** Pestaña que no logró la conexión en vivo: reserva igual, pero debe renovar */
const SIN_VIVO = 'sin-vivo';
const SIN_VIVO_MS = Number(process.env.TURNO_SIN_VIVO_MS ?? 45_000);
/** Da tiempo a que las pantallas abiertas se reconecten tras un reinicio */
const RESCATE_MS = Number(process.env.TURNO_RESCATE_MS ?? 60_000);
const RESCATE_MAX_MS = 24 * 60 * 60_000;
const EN_CURSO = ['ATENDIENDO', 'EN_ATENCION'];

type Remoto = { id: number; estado: string; createdAt: string; operadorRef?: string | null };

const situacion = ({ dato }: Fila) => ({ estado: 'estadoApp' in dato ? dato.estadoApp : dato.estado, operador: dato.operadorRef });
const supervisa = (user: UsuarioSesion) => user.roles.includes('admin') || user.modulos.includes('usuarios');
const actua = (user: UsuarioSesion) => ACCIONES_VALIDACION.some((a) => user.acciones.includes(a));
const claveDe = (clase: Clase, id: number) => `${clase}-${id}`;

/**
 * Cada caso lo trabaja una sola persona a la vez. Vive en memoria: si el servidor se reinicia,
 * las pantallas abiertas vuelven a pedir su turno al reconectarse.
 */
@Injectable()
export class TurnosService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TurnosService.name);
  private readonly turnos = new Map<string, Turno>();
  private reloj?: NodeJS.Timeout;
  private readonly guardando = new Map<string, { usuarioId: number; por: string; fin: Promise<unknown> }>();

  constructor(
    private readonly historial: HistorialAppService,
    private readonly panico: PanicoAppService,
    private readonly reportes: ReportesAppService,
    private readonly gateway: IncidenciasGateway,
  ) {}

  onModuleInit() {
    this.gateway.alDesconectar = (socketId) => {
      for (const [clave, t] of this.turnos) if (t.sockets.delete(socketId) && !t.sockets.size) this.esperar(clave, t);
    };
    // Le quitaron el permiso sobre un caso que tiene abierto: queda libre para quien sí puede
    this.gateway.alCambiarPermisos = (user) => {
      const puede = user.modulos.includes('alertas') && actua(user);
      for (const [clave, t] of this.turnos) {
        if (t.usuarioId !== user.id || (puede && alcanza(user.ambitos, t.aviso))) continue;
        t.sockets.clear();
        void this.liberar(clave, t);
      }
    };
    const ciclo = () => this.rescatar()
      .catch((e) => this.logger.warn(`No se revisaron los casos abandonados: ${e.message}`))
      .finally(() => { this.reloj = setTimeout(ciclo, RESCATE_MS); });
    this.reloj = setTimeout(ciclo, RESCATE_MS);
  }

  onModuleDestroy() {
    clearTimeout(this.reloj);
    for (const t of this.turnos.values()) { clearTimeout(t.espera); clearTimeout(t.vence); }
  }

  /** Quién tiene cada caso, solo de los que a este usuario le tocan. */
  listar(user: UsuarioSesion) {
    return [...this.turnos.values()]
      .filter((t) => alcanza(user.ambitos, t.aviso))
      .map(({ clase, id, por }) => ({ clase, id, por }));
  }

  /** Pide el caso. `por` trae a quien ya lo tiene; con `forzar`, quien supervisa se lo queda. */
  async tomar(clase: Clase, id: number, user: UsuarioSesion, socketId?: string, forzar = false) {
    const caso = await this.historial.exigirVisible(clase, id, user);
    if (!actua(user)) return { caso, por: null, puedeTomar: false };

    const clave = claveDe(clase, id);
    await this.esperarPropio(clave, user);
    const ajeno = this.ajeno(clave, user);
    if (ajeno && !forzar) return { caso, por: ajeno, puedeTomar: supervisa(user) };
    if (ajeno && !supervisa(user)) throw new ForbiddenException('Solo quien supervisa puede quitarle un caso a otra persona');
    this.exigirSinGuardar(clave);

    // Desde aquí hasta anotarlo no hay esperas: aunque entren varios a la vez, solo uno lo consigue
    const enVivo = !!socketId && this.gateway.esSocketDe(socketId, user.id);
    const antes = this.turnos.get(clave);
    let turno = antes;
    if (antes?.usuarioId !== user.id) {
      if (antes) {
        this.quitar(clave, antes);
        this.gateway.emitTurnoPerdido([...antes.sockets], { clase, id, por: user.username });
        this.logger.log(`${clave}: ${user.username} lo tomó de ${antes.por}`);
      }
      turno = { clase, id, usuarioId: user.id, por: user.username, sockets: new Set(), aviso: caso.aviso };
      this.turnos.set(clave, turno);
      this.gateway.emitTurno(caso.aviso, { clase, id, por: user.username });
    }
    this.anotarPestana(clave, turno!, enVivo ? socketId! : SIN_VIVO);
    try {
      return { caso: await this.guardar(clave, user, () => this.atender(clase, id, user)), por: null, puedeTomar: true };
    } catch (e) {
      // Justo lo derivaron a otro rol: no debe quedar reservado por quien ya no lo ve
      if (this.turnos.get(clave) === turno) this.olvidar(clase, id);
      throw e;
    }
  }

  /** Abrirlo es tomarlo: queda "en atención" a nombre de quien entró. */
  private async atender(clase: Clase, id: number, user: UsuarioSesion): Promise<Fila> {
    const caso = await this.historial.exigirVisible(clase, id, user);
    const { estado, operador } = situacion(caso);
    if (caso.registro !== 'por_validar' || (EN_CURSO.includes(estado) && operador === user.username)) return caso;
    try {
      if (clase === 'sos') await this.panico.cambiarEstadoAlerta(id, 'ATENDIENDO', user.username, user.username);
      else await this.reportes.cambiarEstado(id, 'EN_ATENCION', user.username);
      return await this.historial.exigirVisible(clase, id, user);
    } catch (e: any) {
      // El turno ya es suyo: no se le impide atender por esto
      this.logger.warn(`${clase} #${id}: no se pudo marcar en atención: ${e.message}`);
      return caso;
    }
  }

  /** Sin conexión en vivo el turno vence solo, salvo que la pantalla lo siga renovando. */
  private anotarPestana(clave: string, t: Turno, pestana: string) {
    clearTimeout(t.espera);
    clearTimeout(t.vence);
    t.sockets.delete(SIN_VIVO);
    t.sockets.add(pestana);
    if (pestana !== SIN_VIVO) return;
    t.vence = setTimeout(() => {
      if (t.sockets.delete(SIN_VIVO) && !t.sockets.size) void this.liberar(clave, t);
    }, SIN_VIVO_MS);
  }

  async soltar(clase: Clase, id: number, user: UsuarioSesion, socketId: string) {
    const clave = claveDe(clase, id);
    const t = this.turnos.get(clave);
    if (t?.usuarioId !== user.id) return;
    const estaba = [socketId, SIN_VIVO].filter((p) => t.sockets.delete(p)).length > 0;
    if (estaba && !t.sockets.size) await this.liberar(clave, t);
  }

  /** El caso pasó a otro rol: quien lo tenía ya no lo atiende. */
  olvidar(clase: Clase, id: number) {
    const clave = claveDe(clase, id);
    const t = this.turnos.get(clave);
    if (!t) return;
    this.quitar(clave, t);
    this.gateway.emitTurno(t.aviso, { clase, id, por: null });
  }

  /**
   * Toda acción sobre un caso pasa por aquí: se rechaza si lo tiene otra persona, y dos cambios
   * del mismo caso nunca se guardan a la vez.
   */
  async enTurno<T>(clase: Clase, id: number, user: UsuarioSesion, accion: () => Promise<T>): Promise<T> {
    await this.historial.exigirVisible(clase, id, user);
    const clave = claveDe(clase, id);
    await this.esperarPropio(clave, user); // dos clics de la misma persona: uno tras otro
    const ajeno = this.ajeno(clave, user);
    if (ajeno) throw new ConflictException(`${ajeno} está atendiendo este caso`);
    this.exigirSinGuardar(clave);
    return this.guardar(clave, user, accion);
  }

  private async esperarPropio(clave: string, user: UsuarioSesion) {
    for (let g = this.guardando.get(clave); g?.usuarioId === user.id; g = this.guardando.get(clave)) await g.fin;
  }

  private exigirSinGuardar(clave: string) {
    const enCurso = this.guardando.get(clave);
    if (enCurso) throw new ConflictException(`${enCurso.por} está guardando este caso ahora mismo`);
  }

  private async guardar<T>(clave: string, quien: { id: number; username: string }, accion: () => Promise<T>): Promise<T> {
    const trabajo = accion();
    const enCurso = { usuarioId: quien.id, por: quien.username, fin: trabajo.catch(() => {}) };
    this.guardando.set(clave, enCurso);
    try {
      return await trabajo;
    } finally {
      if (this.guardando.get(clave) === enCurso) this.guardando.delete(clave);
    }
  }

  private ajeno(clave: string, user: UsuarioSesion) {
    const t = this.turnos.get(clave);
    return t && t.usuarioId !== user.id ? t.por : null;
  }

  private quitar(clave: string, t: Turno) {
    clearTimeout(t.espera);
    clearTimeout(t.vence);
    if (this.turnos.get(clave) === t) this.turnos.delete(clave);
  }

  private esperar(clave: string, t: Turno) {
    clearTimeout(t.espera);
    t.espera = setTimeout(() => void this.liberar(clave, t), GRACIA_MS);
  }

  /** Lo dejó sin resolver: vuelve a pendiente antes de avisar a los demás, para que alguien más lo atienda. */
  private async liberar(clave: string, t: Turno) {
    await this.guardando.get(clave)?.fin;
    const sigueLibre = () => !t.sockets.size && this.turnos.get(clave) === t;
    if (!sigueLibre()) return;
    await this.guardar(clave, { id: t.usuarioId, username: t.por }, () => this.devolver(t.clase, t.id, t.por))
      .catch((e) => this.logger.warn(`${clave}: no volvió a pendiente: ${e.message}`));
    // Pudo volver a abrirlo, o alguien quitárselo, mientras se guardaba
    if (!sigueLibre()) return;
    this.quitar(clave, t);
    this.gateway.emitTurno(t.aviso, { clase: t.clase, id: t.id, por: null });
  }

  private async devolver(clase: Clase, id: number, por: string) {
    const [lista, conCodigo] = clase === 'sos'
      ? await Promise.all([this.panico.traerTodo<Remoto>('alerts'), this.panico.codigosDeAlertas()])
      : await Promise.all([this.panico.traerTodo<Remoto>('reportes'), this.reportes.codigosDeReportes()]);
    const caso = lista.find((x) => x.id === id);
    if (!caso || !EN_CURSO.includes(caso.estado) || conCodigo.has(id)) return;
    if (clase === 'sos') await this.panico.cambiarEstadoAlerta(id, 'RECIBIDA', por, por);
    else await this.reportes.cambiarEstado(id, 'RECIBIDO', por);
  }

  /**
   * Casos "en atención" que en realidad nadie tiene abiertos, porque el servidor se reinició o no se
   * pudo guardar al soltarlos: vuelven a pendiente en vez de quedar olvidados.
   */
  private async rescatar() {
    const [alertas, reportes] = await Promise.all([this.panico.traerTodo<Remoto>('alerts'), this.panico.traerTodo<Remoto>('reportes')]);
    const todos = [...alertas.map((x) => ({ clase: 'sos' as const, x })), ...reportes.map((x) => ({ clase: 'reporte' as const, x }))];
    for (const { clase, x } of todos) {
      const clave = claveDe(clase, x.id);
      const reciente = Date.now() - new Date(x.createdAt).getTime() < RESCATE_MAX_MS;
      if (!reciente || !EN_CURSO.includes(x.estado) || this.turnos.has(clave) || this.guardando.has(clave)) continue;
      const por = x.operadorRef ?? 'sistema';
      await this.guardar(clave, { id: 0, username: por }, () => this.devolver(clase, x.id, por));
    }
  }
}
