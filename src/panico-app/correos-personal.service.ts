import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import axios from 'axios';
import { AuditoriaService } from '../auditoria/auditoria.service';
import { areaPropia, type UsuarioSesion } from '../auth/alcance';
import { CorreoService } from '../correo/correo.service';
import { correoValido, ocultarCorreo } from '../correo/direcciones';
import { GestionateService } from '../gestionate/gestionate.service';
import { ESTADO_ACTIVO } from '../gestionate/personal';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { correoDeCambio, correoDeCodigo } from './correo-codigo';
import { EnviarCodigoDto } from './dto/enviar-codigo.dto';
import { PanicoAppService } from './panico-app.service';

const DIA_MS = 24 * 60 * 60 * 1000;
const MAX_CAMBIOS_DIA = 3;

const SELECT = {
  dni: true, nombres: true, apellidos: true, celular: true, correo: true, correoActualizado: true,
  cargo: true, subgerencia: true, areaId: true, area: { select: { nombre: true } },
} satisfies Prisma.PersonalSelect;

/** El aprobado en CECOM manda hasta que lo vuelvan a cambiar en Gestionate. */
export const correoDe = (p: { correo: string | null; correoActualizado: string | null }) =>
  correoValido(p.correoActualizado) ?? correoValido(p.correo);

/** A qué correo le llega su código a cada trabajador, y los cambios que pide desde la app. */
@Injectable()
export class CorreosPersonalService {
  private readonly logger = new Logger(CorreosPersonalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly correo: CorreoService,
    private readonly gateway: IncidenciasGateway,
    private readonly app: PanicoAppService,
    private readonly auditoria: AuditoriaService,
    private readonly gestionate: GestionateService,
  ) {}

  private async activo(dni: string) {
    await this.gestionate.ponerAlDia(dni);
    return this.prisma.personal.findFirst({ where: { dni, estado: ESTADO_ACTIVO }, select: SELECT });
  }

  /** Compartido: el código le llegaría también a otra persona. */
  private async esDeOtro(correo: string, dni: string) {
    const igual = { contains: correo, mode: 'insensitive' as const };
    return !!(await this.prisma.personal.count({
      where: { estado: ESTADO_ACTIVO, dni: { not: dni }, OR: [{ correo: igual }, { correoActualizado: igual }] },
    }));
  }

  private async destinoDe(p: { dni: string; correo: string | null; correoActualizado: string | null }) {
    const suyo = correoDe(p);
    if (suyo && !(await this.esDeOtro(suyo, p.dni))) return suyo;
    // En pruebas nada llega al trabajador, así que no hace falta que tenga correo
    return this.correo.destinoPrueba;
  }

  /** Lo que ve en la app antes de pedir el código. Si no es personal responde igual que si no tuviera correo. */
  async consultar(dni: string) {
    const p = await this.activo(dni);
    if (!p) return { destino: null, cambio: null };
    const [destino, cambio] = await Promise.all([
      this.destinoDe(p),
      this.prisma.cambioCorreo.findFirst({
        where: { dni, estado: { in: ['PENDIENTE', 'APROBADO', 'RECHAZADO'] } }, orderBy: { id: 'desc' },
      }),
    ]);
    // Si ya le pusieron en Gestionate el correo que pidió, no queda nada por avisarle
    const porAvisar = cambio && cambio.estado !== 'APROBADO' && cambio.correoNuevo !== correoDe(p);
    return {
      destino: destino && ocultarCorreo(this.correo.destinoPrueba ?? destino),
      cambio: porAvisar ? { estado: cambio.estado, correo: ocultarCorreo(cambio.correoNuevo) } : null,
    };
  }

  /**
   * Envía el código a su correo y devuelve los datos con los que la app crea la cuenta.
   * El mismo mensaje si no es personal o si su correo no sirve: no se confirma quién trabaja aquí.
   */
  async enviarCodigo(dni: string, { codigo, minutos }: EnviarCodigoDto) {
    const p = await this.activo(dni);
    const para = p && (await this.destinoDe(p));
    if (!p || !para) {
      throw new NotFoundException('No encontramos un correo registrado para ese DNI. Registra uno nuevo o pide tu código a la central.');
    }
    const destino = await this.correo.enviar({ para, ...correoDeCodigo(p.nombres, codigo, minutos) });
    return {
      destino: ocultarCorreo(destino),
      nombres: p.nombres, apellidos: p.apellidos, telefono: p.celular ?? '', cargo: p.cargo, area: p.area?.nombre ?? p.subgerencia,
    };
  }

  /** Pide usar otro correo. No cambia nada hasta que CECOM lo apruebe: saber un DNI no demuestra quién es. */
  async pedirCambio(dni: string, texto: string) {
    const nuevo = correoValido(texto);
    if (!nuevo) throw new BadRequestException('Revisa el correo: parece mal escrito');
    if (await this.esDeOtro(nuevo, dni)) throw new BadRequestException('Ese correo no se puede usar. Escribe otro');
    const respuesta = { correo: ocultarCorreo(nuevo), registrado: false };
    const p = await this.activo(dni);
    if (!p) return respuesta;
    const anterior = correoDe(p);
    if (anterior === nuevo) throw new BadRequestException('Ese ya es tu correo registrado: pide el código');
    const hoy = await this.prisma.cambioCorreo.count({ where: { dni, createdAt: { gt: new Date(Date.now() - DIA_MS) } } });
    if (hoy >= MAX_CAMBIOS_DIA) throw new HttpException('Ya pediste varios cambios hoy. Comunícate con la central.', 429);

    try {
      await this.prisma.$transaction([
        this.prisma.cambioCorreo.updateMany({ where: { dni, estado: 'PENDIENTE' }, data: { estado: 'REEMPLAZADO', resueltoEn: new Date() } }),
        this.prisma.cambioCorreo.create({ data: { dni, correoAnterior: anterior, correoNuevo: nuevo } }),
      ]);
    } catch (e) {
      // Dos toques a la vez: el primero ya quedó por revisar
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return respuesta;
      throw e;
    }
    // Quien lo pide solo dio un DNI: queda como hecho desde la app, no a nombre del trabajador
    this.auditoria.registrarSinFallar({
      modulo: 'Personal',
      accion: 'PEDIR_CORREO',
      usuarioAfectado: `${p.nombres} ${p.apellidos} · DNI ${p.dni}`,
      realizadoPor: 'App municipal',
      detalles: { datos: { correoActual: anterior, correoPedido: nuevo } },
    });
    this.gateway.emitCorreoPorAprobar({ nombre: `${p.nombres} ${p.apellidos}` }, p.areaId);
    return { ...respuesta, registrado: true };
  }

  async pendientes(user: UsuarioSesion) {
    const cambios = await this.prisma.cambioCorreo.findMany({ where: { estado: 'PENDIENTE' }, orderBy: { id: 'asc' } });
    const dnis = cambios.map((c) => c.dni);
    const [personas, intentos] = await Promise.all([
      this.prisma.personal.findMany({ where: { dni: { in: dnis }, estado: ESTADO_ACTIVO, ...areaPropia(user) }, select: SELECT }),
      this.prisma.cambioCorreo.groupBy({
        by: ['dni'], where: { dni: { in: dnis }, createdAt: { gt: new Date(Date.now() - DIA_MS) } }, _count: true,
      }),
    ]);
    const porDni = new Map(personas.map((p) => [p.dni, p]));
    const intentosDe = new Map(intentos.map((i) => [i.dni, i._count]));
    return cambios.flatMap((c) => {
      const p = porDni.get(c.dni);
      return p ? [{
        id: c.id, dni: c.dni, correoAnterior: c.correoAnterior, correoNuevo: c.correoNuevo, createdAt: c.createdAt,
        nombres: p.nombres, apellidos: p.apellidos, celular: p.celular, cargo: p.cargo, area: p.area?.nombre ?? p.subgerencia,
        pedidosHoy: intentosDe.get(c.dni) ?? 1,
      }] : [];
    });
  }

  private async tomar(id: number, user: UsuarioSesion) {
    const cambio = await this.prisma.cambioCorreo.findUnique({ where: { id } });
    if (!cambio) throw new NotFoundException('Ese pedido no existe');
    const p = await this.activo(cambio.dni);
    if (!p) throw new BadRequestException('Esa persona ya no está activa en Gestionate');
    const { areaId: permitida } = areaPropia(user);
    if (permitida !== undefined && p.areaId !== permitida) throw new ForbiddenException('Esa persona es de otra área');
    if (cambio.estado !== 'PENDIENTE') throw new ConflictException('Ese pedido ya fue atendido o el trabajador pidió otro correo');
    return { cambio, p, nombre: `${p.nombres} ${p.apellidos} · DNI ${p.dni}` };
  }

  private cerrar(db: Prisma.TransactionClient, id: number, estado: 'APROBADO' | 'RECHAZADO', user: UsuarioSesion) {
    return db.cambioCorreo.updateMany({
      where: { id, estado: 'PENDIENTE' }, data: { estado, resueltoPor: user.username, resueltoEn: new Date() },
    }).then(({ count }) => {
      if (!count) throw new ConflictException('Ese pedido ya fue atendido o el trabajador pidió otro correo');
    });
  }

  /** Guarda el correo y le envía su código sin que tenga que volver a pedirlo. */
  async aprobar(id: number, user: UsuarioSesion) {
    const { cambio, p, nombre } = await this.tomar(id, user);
    if (await this.esDeOtro(cambio.correoNuevo, cambio.dni)) {
      throw new ConflictException('Otro trabajador ya usa ese correo: recházalo para que registre otro');
    }
    await this.prisma.$transaction(async (tx) => {
      await this.cerrar(tx, id, 'APROBADO', user);
      await tx.personal.update({ where: { dni: cambio.dni }, data: { correoActualizado: cambio.correoNuevo } });
    });
    this.gateway.emitCorreoResuelto(p.areaId);

    // Si no fue el trabajador, se entera por su correo de siempre
    const anterior = correoDe(p);
    if (anterior) {
      void this.correo.enviar({ para: anterior, ...correoDeCambio(p.nombres, ocultarCorreo(cambio.correoNuevo)) }).catch(() => {});
    }

    const { url, headers } = this.app.getPanicoBackendConfig();
    try {
      await axios.post(`${url}/api/users/personal/${encodeURIComponent(cambio.dni)}/enviar-codigo`, {}, { headers, timeout: 45_000 });
      return { nombre, correoAnterior: anterior, correo: cambio.correoNuevo, enviado: true };
    } catch (e: any) {
      this.logger.warn(`Correo aprobado, pero no se envió el código: ${e.response?.data?.mensaje ?? e.message}`);
      return { nombre, correoAnterior: anterior, correo: cambio.correoNuevo, enviado: false };
    }
  }

  async rechazar(id: number, user: UsuarioSesion) {
    const { cambio, p, nombre } = await this.tomar(id, user);
    await this.cerrar(this.prisma, id, 'RECHAZADO', user);
    this.gateway.emitCorreoResuelto(p.areaId);
    return { nombre, correoAnterior: correoDe(p), correo: cambio.correoNuevo };
  }
}
