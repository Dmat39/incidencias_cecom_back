import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { alcanza, OTRAS_AREAS, VECINOS, type Aviso } from '../auth/ambito';
import type { UsuarioSesion } from '../auth/alcance';
import { PanicoAppService } from './panico-app.service';
import type { HistorialAppDto, Registro } from './reportes-app.controller';
import { ReportesAppService, type ReporteRemoto } from './reportes-app.service';

type Incidencia = { id: number; codigoIncidencia: string };

/** El botón SOS cuenta como un tipo más dentro de Emergencias. */
export const SUBTIPO_SOS = 'SOS';

export type Clase = 'sos' | 'reporte';

const MIN_MOTIVO = 5;

const NOMBRE_VECINOS = 'Vecinos';
const NOMBRE_OTRAS = 'Otras áreas';

/** El vecino y el trabajador escriben el mismo caso distinto (mayúsculas, tildes): se cuentan juntos. */
const clave = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

const ABIERTOS = ['RECIBIDA', 'ATENDIENDO', 'RECIBIDO', 'EN_ATENCION'];
const DESCARTADOS = ['FALSA', 'CERRADO'];
const CONCILIAR_CADA_MS = Number(process.env.PANICO_CONCILIAR_MS ?? 2 * 60 * 1000);

export type Fila = Awaited<ReturnType<HistorialAppService['listar']>>['data'][number];

/** Lista única de lo que llegó de la app (SOS y reportes) y si terminó o no en Registro general. */
@Injectable()
export class HistorialAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HistorialAppService.name);
  private reloj?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly panico: PanicoAppService,
    private readonly reportes: ReportesAppService,
  ) {}

  onModuleInit() {
    const revisar = () => this.conciliar()
      .catch((e) => this.logger.warn(`No se pudo revisar los avisos de la app: ${e.message}`))
      .finally(() => { this.reloj = setTimeout(revisar, CONCILIAR_CADA_MS); });
    this.reloj = setTimeout(revisar, CONCILIAR_CADA_MS);
  }

  onModuleDestroy() {
    clearTimeout(this.reloj);
  }

  /** Todo lo que llegó y le toca a este usuario según su rol, con el área responsable de cada caso. */
  private async filas(user: UsuarioSesion, fecha?: string) {
    const [alertas, reportes, deAlertas, deReportes, areas, derivadas] = await Promise.all([
      this.panico.traerTodo<any>('alerts', fecha),
      this.panico.traerTodo<ReporteRemoto>('reportes', fecha),
      this.panico.codigosDeAlertas(),
      this.reportes.codigosDeReportes(),
      this.prisma.area.findMany({ where: { habilitado: true }, orderBy: { id: 'asc' }, select: { codigo: true, nombre: true } }),
      this.prisma.derivacion.findMany({
        where: { medio: 'AREA' }, orderBy: { id: 'asc' }, select: { clase: true, avisoId: true, rolId: true, area: { select: { codigo: true, nombre: true } } },
      }),
    ]);
    const derivadaA = new Map(derivadas.map((d) => [`${d.clase}-${d.avisoId}`, { ...d.area!, rolId: d.rolId }])); // queda la última
    const deReporte = (r: ReporteRemoto) =>
      r.esPersonal ? areas.find((a) => a.nombre === r.area) ?? { codigo: OTRAS_AREAS, nombre: NOMBRE_OTRAS } : { codigo: VECINOS, nombre: NOMBRE_VECINOS };
    const registroDe = (inc: Incidencia | null, estado: string): Registro =>
      inc ? 'con_codigo' : ABIERTOS.includes(estado) ? 'por_validar' : DESCARTADOS.includes(estado) ? 'descartado' : 'sin_codigo';
    const aviso = (categoria: string, origen: string, lugar?: { id: number } | null, derivada?: { codigo: string; rolId: number | null }): Aviso =>
      ({ categoria, origen: derivada?.codigo ?? origen, lugar: lugar?.id ?? null, rolId: derivada?.rolId });

    const todo = [
      ...alertas.map((a) => {
        const inc = deAlertas.get(a.id) ?? null;
        const derivada = derivadaA.get(`sos-${a.id}`);
        const dato = { ...this.panico.formatoAlerta(a, inc), derivadaA: derivada?.nombre ?? null };
        return {
          clase: 'sos' as const, fecha: a.createdAt as string, categoria: 'emergencia', subtipo: SUBTIPO_SOS, origen: NOMBRE_VECINOS,
          registro: registroDe(inc, a.estado), dato, aviso: aviso('sos', VECINOS, dato.jurisdiccion, derivada),
        };
      }),
      ...reportes.map((r) => {
        const inc = deReportes.get(r.id) ?? null;
        const jurisdiccion = this.panico.jurisdiccionNombre(r.lat, r.lng);
        const derivada = derivadaA.get(`reporte-${r.id}`);
        const origen = deReporte(r);
        return {
          clase: 'reporte' as const, fecha: r.createdAt, categoria: r.categoria, subtipo: r.subtipo, origen: origen.nombre,
          registro: registroDe(inc, r.estado),
          dato: { ...r, jurisdiccion, incidenciaCecom: inc, derivadaA: derivada?.nombre ?? null }, aviso: aviso(r.categoria, origen.codigo, jurisdiccion, derivada),
        };
      }),
    ];
    return { filas: todo.filter((f) => alcanza(user.ambitos, f.aviso)), nombresArea: areas.map((a) => a.nombre) };
  }

  /** Un solo caso, si a este usuario le toca; si no, responde igual que si no existiera. */
  async exigirVisible(clase: Clase, id: number, user: UsuarioSesion): Promise<Fila> {
    const buscar = async () => (await this.filas(user)).filas.find((f) => f.clase === clase && f.dato.id === id);
    let fila = await buscar();
    if (!fila) {
      this.panico.olvidarLista(); // pudo llegar hace un instante
      fila = await buscar();
    }
    if (!fila) throw new NotFoundException('Ese caso no existe o le corresponde a otra área');
    return fila;
  }

  /** Que pueda pasar el caso a ese estado: cerrarlo sin código exige permiso y un motivo. */
  async exigirCambio(clase: Clase, id: number, estado: string, motivo: string | undefined, user: UsuarioSesion) {
    const { dato } = await this.exigirVisible(clase, id, user);
    const actual = 'estadoApp' in dato ? dato.estadoApp : dato.estado;
    if (!ABIERTOS.includes(actual)) {
      throw new ConflictException(`Este caso ya se cerró${dato.operadorRef ? ` (${dato.operadorRef})` : ''}. Actualiza la lista`);
    }
    const sinCodigo = !ABIERTOS.includes(estado) && !dato.incidenciaCecom;
    if (!user.acciones.includes(sinCodigo ? 'descartar' : 'validar')) throw new ForbiddenException('Tu rol no permite esta acción');
    const texto = typeof motivo === 'string' ? motivo.trim() : '';
    if (sinCodigo && texto.length < MIN_MOTIVO) throw new BadRequestException('Escribe el motivo (mínimo 5 letras)');
    return sinCodigo ? texto.slice(0, 300) : undefined;
  }

  /** Alertas SOS de hoy y de la semana, para el panel general. */
  async stats(user: UsuarioSesion) {
    const dia = (f: string | Date) => new Date(f).toLocaleDateString('sv-SE', { timeZone: 'America/Lima' });
    const desde = dia(new Date(Date.now() - 6 * 24 * 60 * 60_000));
    const alertas = (await this.filas(user)).filas.filter((f) => f.clase === 'sos').sort((a, b) => b.fecha.localeCompare(a.fecha));
    return {
      hoy: alertas.filter((f) => dia(f.fecha) === dia(new Date())).length,
      semana: alertas.filter((f) => dia(f.fecha) >= desde).length,
      ultimas: alertas.slice(0, 5).map((f) => ({ ...f.dato, situacion: { descripcion: (f.dato as { estadoApp: string }).estadoApp } })),
    };
  }

  async listar(q: HistorialAppDto, user: UsuarioSesion) {
    const { filas: todo, nombresArea } = await this.filas(user, q.fecha);

    const subtipo = q.subtipo && clave(q.subtipo);
    const enTipo = (f: (typeof todo)[number]) =>
      (!q.categoria || f.categoria === q.categoria) && (!subtipo || clave(f.subtipo) === subtipo);
    const enRegistro = (f: (typeof todo)[number]) => !q.registro || f.registro === q.registro;
    // Lo derivado cuenta donde se atiende ahora
    const grupo = (f: (typeof todo)[number]) => f.dato.derivadaA ?? f.origen;
    const enOrigen = (f: (typeof todo)[number]) => !q.origen || grupo(f) === q.origen;

    // Cada grupo de conteos ignora su propio filtro, para ver cuánto hay en las demás opciones
    const conteos = new Map<string, { categoria: string; subtipo: string; total: number }>();
    const porRegistro: Record<Registro, number> = { por_validar: 0, con_codigo: 0, sin_codigo: 0, descartado: 0 };
    const porOrigen = new Map([NOMBRE_VECINOS, ...nombresArea].map((o) => [o, 0]));
    for (const f of todo) {
      if (enTipo(f) && enRegistro(f)) porOrigen.set(grupo(f), (porOrigen.get(grupo(f)) ?? 0) + 1);
      if (!enOrigen(f)) continue;
      if (enTipo(f)) porRegistro[f.registro]++;
      if (!enRegistro(f)) continue;
      const k = `${f.categoria}|${clave(f.subtipo)}`;
      const c = conteos.get(k) ?? { categoria: f.categoria, subtipo: f.subtipo, total: 0 };
      c.total++;
      if (f.subtipo > c.subtipo) c.subtipo = f.subtipo; // el mismo texto siempre, venga primero uno u otro
      conteos.set(k, c);
    }

    const filas = todo.filter((f) => enTipo(f) && enRegistro(f) && enOrigen(f)).sort((a, b) => b.fecha.localeCompare(a.fecha));
    return {
      data: filas.slice((q.page - 1) * q.limit, q.page * q.limit),
      total: filas.length,
      page: q.page,
      limit: q.limit,
      totalPages: Math.ceil(filas.length / q.limit),
      conteos: [...conteos.values()],
      porRegistro,
      porOrigen: [...porOrigen].map(([origen, total]) => ({ origen, total })),
    };
  }

  /**
   * Si la app no respondió justo al crear la incidencia, su aviso quedó abierto o sin código.
   * Esta revisión lo corrige sola; mientras tanto el historial ya muestra el código.
   */
  async conciliar() {
    const [alertas, reportes, deAlertas, deReportes] = await Promise.all([
      this.panico.traerTodo<any>('alerts'),
      this.panico.traerTodo<ReporteRemoto>('reportes'),
      this.panico.codigosDeAlertas(),
      this.reportes.codigosDeReportes(),
    ]);
    for (const a of alertas) {
      if (!deAlertas.has(a.id) || !ABIERTOS.includes(a.estado)) continue;
      await this.panico.cerrarAlerta(a.id)
        .then(() => this.logger.log(`Alerta #${a.id} cerrada: ya tenía la incidencia ${deAlertas.get(a.id)!.codigoIncidencia}`))
        .catch((e) => this.logger.warn(`Alerta #${a.id}: sigue sin cerrarse en la app: ${e.message}`));
      this.panico.olvidarLista();
    }
    for (const r of reportes) {
      const codigo = deReportes.get(r.id)?.codigoIncidencia;
      if (!codigo || r.codigoIncidencia === codigo) continue;
      await this.reportes.cambiarEstado(r.id, r.estado === 'RECIBIDO' ? 'EN_ATENCION' : r.estado, r.operadorRef ?? undefined, codigo)
        .then(() => this.logger.log(`Reporte #${r.id}: la app recibió su código ${codigo}`))
        .catch((e) => this.logger.warn(`Reporte #${r.id}: la app sigue sin su código: ${e.message}`));
    }
  }
}
