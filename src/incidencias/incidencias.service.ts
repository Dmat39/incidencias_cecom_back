import { Injectable, Logger, NotFoundException, ConflictException, InternalServerErrorException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateIncidenciaDto } from './dto/create-incidencia.dto';
import {
  UpdateIncidenciaDto,
  UpdateEstadoDto,
  UpdateAtencionDto,
} from './dto/update-incidencia.dto';
import type { Alcance } from '../auth/alcance';
import { enLima } from '../common/lima';
import { FilterIncidenciaDto } from './dto/filter-incidencia.dto';
import { IncidenciasGateway } from './incidencias.gateway';
import { EvidenciasService } from 'src/evidencias/evidencias.service';

/** Retorna la fecha actual en zona horaria Lima (PET, UTC-5) como 'YYYY-MM-DD' */
function limaDate(date: Date = new Date()): string {
  return enLima(date).slice(0, 10);
}

/** Convierte una fecha Lima 'YYYY-MM-DD' al inicio del día en UTC (00:00 PET = 05:00 UTC) */
function limaStartOfDay(dateStr: string): Date {
  return new Date(dateStr + 'T05:00:00.000Z');
}

/** Convierte una fecha Lima 'YYYY-MM-DD' al fin del día en UTC (23:59:59.999 PET = 04:59:59.999 UTC del día siguiente) */
function limaEndOfDay(dateStr: string): Date {
  const base = new Date(dateStr + 'T05:00:00.000Z');
  base.setDate(base.getDate() + 1);
  return new Date(base.getTime() - 1);
}

/**
 * Un prefijo se interpola en SQL crudo para construir el nombre de la
 * secuencia, así que solo se aceptan letras mayúsculas. Con esto, el valor
 * que venga de medio_reportes.codigo no puede inyectar nada.
 */
const PREFIJO_VALIDO = /^[A-Z]{1,6}$/;

const MAX_INTENTOS_CODIGO = 10;
const MAX_DIAS_MAPA = 92;

const INCLUDE_INCIDENCIA = {
  area: { select: { id: true, codigo: true, nombre: true } },
  unidad: true,
  tipoCaso: true,
  subTipoCaso: true,
  tipoReportante: true,
  severidad: true,
  jurisdiccion: true,
  situacion: true,
  medio: true,
  operador: true,
  usuario: { select: { id: true, nombres: true, apellidos: true, username: true } },
  estadoProceso: true,
  generoAgresor: true,
  generoVictima: true,
  severidadProceso: true,
  serenos: { include: { sereno: true } },
  evidencias: true,
};

/** Lo que muestra la tabla de Registro general; el resto se pide al abrir la incidencia */
const SELECT_LISTA = {
  id: true, codigoIncidencia: true, registradoEn: true, direccion: true, areaId: true,
  unidad: { select: { id: true, descripcion: true } },
  tipoCaso: { select: { id: true, codigo: true, descripcion: true } },
  subTipoCaso: { select: { id: true, codigo: true, descripcion: true } },
  severidad: { select: { id: true, descripcion: true } },
  situacion: { select: { id: true, descripcion: true } },
} satisfies Prisma.IncidenciaSelect;

export const TURNOS = { mañana: 'mañana', tarde: 'tarde', noche: 'noche' } as const;
export type Turno = keyof typeof TURNOS;
/** Hora de Lima en que empieza cada turno; duran 8 horas */
const INICIO_TURNO: Record<Turno, string> = { mañana: '06', tarde: '14', noche: '22' };
const DIA_MS = 24 * 60 * 60_000;
const HORA_LIMA = Prisma.sql`("registradoEn" AT TIME ZONE 'America/Lima')`;
/** El turno de cada fila, con las mismas horas que INICIO_TURNO */
const TURNO_SQL = Prisma.sql`CASE WHEN extract(hour FROM ${HORA_LIMA}) BETWEEN 6 AND 13 THEN 'mañana' WHEN extract(hour FROM ${HORA_LIMA}) BETWEEN 14 AND 21 THEN 'tarde' ELSE 'noche' END`;

/** Lo registrado en un turno: un tramo por día, desde la noche anterior al primero. */
function enTurno(turno: Turno, desde: Date, hasta: Date): Prisma.IncidenciaWhereInput {
  const tramos: Prisma.IncidenciaWhereInput[] = [];
  for (let t = new Date(`${limaDate(new Date(desde.getTime() - DIA_MS))}T${INICIO_TURNO[turno]}:00:00-05:00`).getTime(); t <= hasta.getTime(); t += DIA_MS) {
    tramos.push({ registradoEn: { gte: new Date(t), lt: new Date(t + DIA_MS / 3) } });
  }
  return { OR: tramos };
}

/** Lo que se elige con un clic en el panel */
interface FiltrosPanel { areaId?: number; situacionId?: number; severidadId?: number; turno?: Turno }

@Injectable()
export class IncidenciasService {
  /** Se eliminó una incidencia: puede ser la de un caso de la app */
  alBorrar?: (incidencia: { alertaAppId: number | null; reporteAppId: number | null }) => void;
  private readonly logger = new Logger(IncidenciasService.name);

  constructor(
    private prisma: PrismaService,
    private gateway: IncidenciasGateway,
    private evidenciasService: EvidenciasService,
  ) {}

  async findAll(filters: FilterIncidenciaDto, alcance: Alcance) {
    const { page = 1, limit = 20, fechaInicio, fechaFin, search, ...rest } = filters;
    const skip = (page - 1) * limit;

    const where: any = { ...alcance };
    if (fechaInicio || fechaFin) {
      where.registradoEn = {};
      // Perú = UTC-5: inicio del día 00:00 PET = 05:00 UTC; fin del día 23:59:59.999 PET = 04:59:59.999 UTC del día siguiente
      if (fechaInicio) {
        where.registradoEn.gte = new Date(fechaInicio + 'T05:00:00.000Z');
      }
      if (fechaFin) {
        const hastaBase = new Date(fechaFin + 'T05:00:00.000Z');
        hastaBase.setDate(hastaBase.getDate() + 1);
        where.registradoEn.lte = new Date(hastaBase.getTime() - 1);
      }
    }
    if (rest.situacionId)   where.situacionId   = rest.situacionId;
    if (rest.areaId)        where.AND           = [{ areaId: rest.areaId }]; // se suma al alcance, no lo reemplaza
    if (rest.unidadId)      where.unidadId      = rest.unidadId;
    if (rest.jurisdiccionId) where.jurisdiccionId = rest.jurisdiccionId;
    if (rest.severidadId)   where.severidadId   = rest.severidadId;
    if (rest.medioId)       where.medioId       = rest.medioId;
    if (rest.tipoCasoId)    where.tipoCasoId    = rest.tipoCasoId;
    if (rest.subTipoCasoId) where.subTipoCasoId = rest.subTipoCasoId;
    if (search?.trim()) {
      const contiene = { contains: search.trim(), mode: 'insensitive' as const };
      // Los catálogos son cortos: buscar ahí primero evita cruzarlos con todas las incidencias
      const [tipos, unidades] = await Promise.all([
        this.prisma.tipoCaso.findMany({ where: { descripcion: contiene }, select: { id: true } }),
        this.prisma.unidad.findMany({ where: { descripcion: contiene }, select: { id: true } }),
      ]);
      where.OR = [
        { codigoIncidencia: contiene },
        { direccion: contiene },
        ...(tipos.length ? [{ tipoCasoId: { in: tipos.map((t) => t.id) } }] : []),
        ...(unidades.length ? [{ unidadId: { in: unidades.map((u) => u.id) } }] : []),
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.incidencia.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: SELECT_LISTA,
      }),
      this.prisma.incidencia.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Fuera del alcance responde 404, igual que si no existiera. */
  async findOne(id: number, alcance: Alcance) {
    const inc = await this.prisma.incidencia.findFirst({
      where: { id, ...alcance },
      include: INCLUDE_INCIDENCIA,
    });
    if (!inc) throw new NotFoundException(`Incidencia #${id} no encontrada`);
    return inc;
  }

  async findByCodigo(codigo: string, alcance: Alcance) {
    const inc = await this.prisma.incidencia.findFirst({
      where: { codigoIncidencia: codigo, ...alcance },
      include: INCLUDE_INCIDENCIA,
    });
    if (!inc) throw new NotFoundException(`Incidencia ${codigo} no encontrada`);
    return inc;
  }

  async getDashboardStats(alcance: Alcance, fechaInicio?: string, fechaFin?: string, tipoCasoIds?: number[], subTipoCasoIds?: number[], panel: FiltrosPanel = {}) {
    // Default: lunes de la semana actual → hoy, calculados en zona Lima
    const todayLima = limaDate();
    const todayRef  = new Date(todayLima + 'T12:00:00Z'); // mediodía UTC del día Lima actual
    const day  = todayRef.getDay(); // 0=dom,1=lun,...
    const diff = (day === 0 ? -6 : 1 - day);
    const lunesRef = new Date(todayRef);
    lunesRef.setDate(todayRef.getDate() + diff);
    const defaultInicio = limaDate(lunesRef);
    const defaultFin    = todayLima;

    const desde = limaStartOfDay(fechaInicio || defaultInicio);
    const hasta  = limaEndOfDay(fechaFin    || defaultFin);
    const where: any = { ...alcance, registradoEn: { gte: desde, lte: hasta } };
    if (tipoCasoIds?.length)    where.tipoCasoId    = { in: tipoCasoIds };
    if (subTipoCasoIds?.length) where.subTipoCasoId = { in: subTipoCasoIds };

    // Cada reparto ignora su propio filtro: al elegir una opción se siguen viendo las demás
    const elegido: Record<keyof FiltrosPanel, Prisma.IncidenciaWhereInput | undefined> = {
      areaId: panel.areaId ? { areaId: panel.areaId } : undefined,
      situacionId: panel.situacionId ? { situacionId: panel.situacionId } : undefined,
      severidadId: panel.severidadId ? { severidadId: panel.severidadId } : undefined,
      turno: panel.turno ? enTurno(panel.turno, desde, hasta) : undefined,
    };
    const base = where;
    const sin = (propio?: keyof FiltrosPanel): Prisma.IncidenciaWhereInput => ({
      ...base,
      AND: Object.entries(elegido).flatMap(([k, f]) => (f && k !== propio ? [f] : [])),
    });
    const filtrado = sin();
    const [areas, porArea] = await Promise.all([
      this.prisma.area.findMany({ where: { habilitado: true, id: alcance.areaId }, orderBy: { id: 'asc' }, select: { id: true, nombre: true } }),
      this.prisma.incidencia.groupBy({ by: ['areaId'], where: sin('areaId'), _count: { id: true } }),
    ]);
    const byArea = areas.map((a) => ({ ...a, value: porArea.find((g) => g.areaId === a.id)?._count.id ?? 0 }));

    const [total, grouped, groupedSev, groupedTipo, groupedSubtipo, estados, severidadesAll, recientes, porDia] = await Promise.all([
      this.prisma.incidencia.count({ where: filtrado }),
      this.prisma.incidencia.groupBy({ by: ['situacionId'], where: sin('situacionId'), _count: { id: true } }),
      this.prisma.incidencia.groupBy({ by: ['severidadId'], where: sin('severidadId'), _count: { id: true } }),
      this.prisma.incidencia.groupBy({ by: ['tipoCasoId'], where: filtrado, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 8 }),
      this.prisma.incidencia.groupBy({ by: ['subTipoCasoId'], where: filtrado, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 8 }),
      this.prisma.estadoIncidencia.findMany({ select: { id: true, descripcion: true } }),
      this.prisma.severidad.findMany({ select: { id: true, descripcion: true } }),
      this.prisma.incidencia.findMany({
        where: filtrado,
        take: 8,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true, codigoIncidencia: true, direccion: true, registradoEn: true,
          tipoCaso:    { select: { codigo: true, descripcion: true } },
          subTipoCaso: { select: { codigo: true, descripcion: true } },
          situacion:   { select: { descripcion: true } },
          severidad:   { select: { descripcion: true } },
        },
      }),
      this.contarPorDia(alcance, desde, hasta, tipoCasoIds, subTipoCasoIds, panel),
    ]);

    // Lookup tipo y subtipo por IDs encontrados
    const tipoIds    = groupedTipo.map((g) => g.tipoCasoId).filter(Boolean) as number[];
    const subtipoIds = groupedSubtipo.map((g) => g.subTipoCasoId).filter(Boolean) as number[];
    const [tipoCasos, subTipoCasos] = await Promise.all([
      tipoIds.length    ? this.prisma.tipoCaso.findMany({ where: { id: { in: tipoIds } }, select: { id: true, descripcion: true } })    : [],
      subtipoIds.length ? this.prisma.subTipoCaso.findMany({ where: { id: { in: subtipoIds } }, select: { id: true, descripcion: true } }) : [],
    ]);

    const estadoMap  = Object.fromEntries(estados.map((e) => [e.id, e.descripcion]));
    const sevMap     = Object.fromEntries(severidadesAll.map((s) => [s.id, s.descripcion]));
    const tipoMap    = Object.fromEntries(tipoCasos.map((t) => [t.id, t.descripcion]));
    const subtipoMap = Object.fromEntries(subTipoCasos.map((s) => [s.id, s.descripcion]));

    const byEstado = grouped.map((g) => ({ id: g.situacionId, name: estadoMap[g.situacionId ?? 0] || 'Sin estado', value: g._count.id }));
    const sum = (keyword: string) => byEstado.filter((e) => e.name.toLowerCase().includes(keyword)).reduce((acc, e) => acc + e.value, 0);

    const bySeveridad = groupedSev
      .filter((g) => g.severidadId)
      .map((g) => ({ id: g.severidadId!, name: sevMap[g.severidadId!] || 'Sin severidad', value: g._count.id }))
      .sort((a, b) => b.value - a.value);

    const byTipoCaso = groupedTipo
      .filter((g) => g.tipoCasoId)
      .map((g) => ({ id: g.tipoCasoId!, name: tipoMap[g.tipoCasoId!] || 'Sin tipo', value: g._count.id }));

    const bySubTipoCaso = groupedSubtipo
      .filter((g) => g.subTipoCasoId)
      .map((g) => ({ id: g.subTipoCasoId!, name: subtipoMap[g.subTipoCasoId!] || 'Sin subtipo', value: g._count.id }));

    // El reparto por turno muestra los tres; la tendencia, solo el elegido
    const porTurno: Record<Turno, number> = { mañana: 0, tarde: 0, noche: 0 };
    const porFecha = new Map<string, number>();
    for (const { fecha, turno, total } of porDia) {
      porTurno[turno] += total;
      if (!panel.turno || panel.turno === turno) porFecha.set(fecha, (porFecha.get(fecha) ?? 0) + total);
    }
    const tendencia = [...porFecha].map(([fecha, total]) => ({ fecha, total }));

    return {
      total,
      pendientes: sum('pendiente'),
      enAtencion: sum('atenci'),
      atendidas:  sum('atendida'),
      byArea,
      byEstado,
      bySeveridad,
      byTipoCaso,
      bySubTipoCaso,
      porTurno,
      tendencia,
      recientes,
    };
  }

  /** Cuántas hubo por día y turno. Suma la base de datos: con un año entero no se traen miles de filas. */
  private contarPorDia(
    alcance: Alcance, desde: Date, hasta: Date, tipos: number[] | undefined, subtipos: number[] | undefined, { areaId, situacionId, severidadId }: FiltrosPanel,
  ) {
    const en = (columna: string, ids?: number[]) => (ids ? [Prisma.sql`${Prisma.raw(`"${columna}"`)} = ANY(${ids})`] : []);
    const condiciones = [
      Prisma.sql`"registradoEn" BETWEEN ${desde} AND ${hasta}`,
      ...en('areaId', alcance.areaId?.in),
      ...en('tipoCasoId', tipos?.length ? tipos : undefined),
      ...en('subTipoCasoId', subtipos?.length ? subtipos : undefined),
      ...en('areaId', areaId ? [areaId] : undefined),
      ...en('situacionId', situacionId ? [situacionId] : undefined),
      ...en('severidadId', severidadId ? [severidadId] : undefined),
    ];
    return this.prisma.$queryRaw<{ fecha: string; turno: Turno; total: number }[]>`
      SELECT to_char(${HORA_LIMA}, 'YYYY-MM-DD') AS fecha, ${TURNO_SQL} AS turno, count(*)::int AS total
      FROM "incidencias" WHERE ${Prisma.join(condiciones, ' AND ')} GROUP BY 1, 2 ORDER BY 1`;
  }

  async findMapa(alcance: Alcance, fechaInicio?: string, fechaFin?: string, turno?: string) {
    const desdeDia = fechaInicio || limaDate();
    const hastaDia = fechaFin   || limaDate();
    const dias = (Date.parse(hastaDia) - Date.parse(desdeDia)) / 86_400_000;
    if (!(dias >= 0)) throw new BadRequestException('Revisa las fechas del mapa');
    // Todo el historial son cientos de miles de puntos: pedirlo frenaría a los demás
    if (dias > MAX_DIAS_MAPA) throw new BadRequestException('El mapa muestra como máximo 3 meses');

    const SELECT = {
      id: true,
      codigoIncidencia: true,
      latitud: true,
      longitud: true,
      situacionId: true,
      areaId: true,
      tipoCasoId: true,
      registradoEn: true,
    };
    // Los nombres van una sola vez, no repetidos en cada punto
    const conNombres = async (puntos: Promise<object[]>) => {
      const nombre = { select: { id: true, descripcion: true } };
      const [filas, situaciones, tipos] = await Promise.all([
        puntos, this.prisma.estadoIncidencia.findMany(nombre), this.prisma.tipoCaso.findMany(nombre),
      ]);
      return { puntos: filas, situaciones, tipos };
    };

    const BASE = { ...alcance, latitud: { not: null }, longitud: { not: null } };

    if (turno === 'mañana' || turno === 'tarde' || turno === 'noche') {
      const ranges: Array<{ gte: Date; lte: Date }> = [];
      // cursor = inicio del día Lima (00:00 PET = 05:00 UTC)
      const cursor = limaStartOfDay(desdeDia);
      const limit  = limaStartOfDay(hastaDia);

      while (cursor <= limit) {
        const H = 60 * 60 * 1000;
        if (turno === 'mañana') {
          // 06:00–13:59:59.999 PET = cursor+6h a cursor+14h-1ms
          ranges.push({ gte: new Date(cursor.getTime() + 6 * H), lte: new Date(cursor.getTime() + 14 * H - 1) });
        } else if (turno === 'tarde') {
          // 14:00–21:59:59.999 PET = cursor+14h a cursor+22h-1ms
          ranges.push({ gte: new Date(cursor.getTime() + 14 * H), lte: new Date(cursor.getTime() + 22 * H - 1) });
        } else {
          // 22:00–05:59:59.999 PET = cursor+22h a cursor+30h-1ms
          ranges.push({ gte: new Date(cursor.getTime() + 22 * H), lte: new Date(cursor.getTime() + 30 * H - 1) });
        }
        cursor.setDate(cursor.getDate() + 1);
      }

      return conNombres(this.prisma.incidencia.findMany({
        where: { ...BASE, OR: ranges.map((r) => ({ registradoEn: r })) },
        select: SELECT,
      }));
    }

    return conNombres(this.prisma.incidencia.findMany({
      where: {
        ...BASE,
        registradoEn: {
          gte: limaStartOfDay(desdeDia),
          lte: limaEndOfDay(hastaDia),
        },
      },
      select: SELECT,
    }));
  }

  async findCalor(alcance: Alcance) {
    return this.prisma.incidencia.findMany({
      where: { ...alcance, latitud: { not: null }, longitud: { not: null } },
      select: { latitud: true, longitud: true },
    });
  }

  /** La incidencia nace en el área de quien la registra. */
  async create(dto: CreateIncidenciaDto, usuario: { id: number; areaId: number }, alertaAppId?: number) {
    const area = await this.prisma.area.findUniqueOrThrow({ where: { id: usuario.areaId }, select: { usaTipos: true, unidadId: true } });
    const unidadId = dto.unidadId ?? area.unidadId;
    if (area.usaTipos && !(unidadId && dto.tipoCasoId && dto.subTipoCasoId)) {
      throw new BadRequestException('La unidad, el tipo y el subtipo de caso son obligatorios');
    }
    const incidencia = await this.registrar({
      ...dto,
      unidadId,
      ...(area.usaTipos ? {} : { tipoCasoId: null, subTipoCasoId: null }),
      ...this.normalizarMotos(dto),
      ocurridoEn: dto.ocurridoEn ? new Date(dto.ocurridoEn + '-05:00') : undefined,
      alertaAppId,
      usuarioId: usuario.id,
      areaId: usuario.areaId,
      registradoEn: new Date(),
    });
    this.gateway.emitNuevaIncidencia(incidencia);
    return incidencia;
  }

  /**
   * Guarda la incidencia con su código. Nace ATENDIDA, salvo que se elija otro estado. Si el código ya estaba usado toma el siguiente;
   * si el aviso de la app ya tenía incidencia responde 409 con ese código.
   * `auditoria` se guarda en la misma operación: o quedan las dos cosas o ninguna.
   */
  async registrar(
    data: Prisma.IncidenciaUncheckedCreateInput,
    auditoria?: Omit<Prisma.AuditoriaUsuarioUncheckedCreateInput, 'usuarioAfectado'>,
  ) {
    const situacionId = data.situacionId ?? (await this.prisma.estadoIncidencia.findFirst({
      where: { descripcion: { equals: 'ATENDIDA', mode: 'insensitive' }, habilitado: true }, select: { id: true },
    }))?.id;
    for (let intento = 1; ; intento++) {
      const codigoIncidencia = await this.generarCodigo(data.medioId ?? undefined);
      try {
        const [incidencia] = await this.prisma.$transaction([
          this.prisma.incidencia.create({ data: { ...data, situacionId, codigoIncidencia }, include: INCLUDE_INCIDENCIA }),
          ...(auditoria ? [this.prisma.auditoriaUsuario.create({ data: { ...auditoria, usuarioAfectado: codigoIncidencia } })] : []),
        ]);
        return incidencia as Prisma.IncidenciaGetPayload<{ include: typeof INCLUDE_INCIDENCIA }>;
      } catch (e) {
        const repetido = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' ? String(e.meta?.target) : '';
        if (repetido.includes('AppId')) {
          await this.exigirSinIncidencia({ alertaAppId: data.alertaAppId, reporteAppId: data.reporteAppId });
        }
        if (repetido.includes('codigoIncidencia') && intento < MAX_INTENTOS_CODIGO) {
          await this.adelantarContador(codigoIncidencia);
          continue;
        }
        this.logger.error(`No se registró la incidencia: ${(e as Error).message}`);
        throw new InternalServerErrorException('Error al registrar la incidencia. Intente nuevamente.');
      }
    }
  }

  /** 409 si el aviso de la app ya tiene su incidencia. */
  async exigirSinIncidencia(origen: { alertaAppId?: number | null; reporteAppId?: number | null }) {
    const { alertaAppId, reporteAppId } = origen;
    const ya = await this.prisma.incidencia.findFirst({
      where: alertaAppId ? { alertaAppId } : { reporteAppId: reporteAppId! },
      select: { codigoIncidencia: true },
    });
    if (!ya) return;
    const aviso = alertaAppId ? `La alerta SOS #${alertaAppId}` : `El reporte #${reporteAppId}`;
    throw new ConflictException(`${aviso} ya tiene la incidencia ${ya.codigoIncidencia}`);
  }

  /**
   * El tipo de motos solo tiene sentido si participaron motorizados: al marcar
   * "No" se limpia, para que no quede un tipo de moto colgado de una edición
   * anterior.
   */
  private normalizarMotos(dto: { participacionMotorizados?: boolean }) {
    return dto.participacionMotorizados === false ? { tipoMotos: null } : {};
  }

  /**
   * El medio define el prefijo del código, y el código NO se regenera al
   * editar. Cambiarlo deja la incidencia con un código que ya no describe su
   * medio, así que solo lo puede hacer un admin.
   *
   * Se compara contra el valor actual en vez de rechazar por presencia: el
   * formulario de edición reenvía siempre el medioId, y un reenvío del mismo
   * valor no es un cambio.
   */
  private assertPuedeCambiarMedio(
    medioActual: number | null | undefined,
    medioNuevo: number | null | undefined,
    roles: string[] = [],
  ) {
    if (medioNuevo === undefined || medioNuevo === null) return;
    if (medioNuevo === medioActual) return;
    if (roles.includes('admin')) return;
    throw new ForbiddenException(
      'Solo un administrador puede cambiar el medio de una incidencia ya registrada.',
    );
  }

  async update(id: number, dto: UpdateIncidenciaDto, alcance: Alcance, roles: string[] = []) {
    const actual = await this.findOne(id, alcance);
    this.assertPuedeCambiarMedio(actual.medioId, dto.medioId, roles);
    const incidencia = await this.prisma.incidencia.update({
      where: { id },
      data: { ...dto, ...this.normalizarMotos(dto) } as any,
      include: INCLUDE_INCIDENCIA,
    });
    this.gateway.emitIncidenciaActualizada(incidencia);
    return incidencia;
  }

  async updateEstado(id: number, dto: UpdateEstadoDto, alcance: Alcance) {
    await this.findOne(id, alcance);
    const incidencia = await this.prisma.incidencia.update({
      where: { id },
      data: dto,
      include: INCLUDE_INCIDENCIA,
    });
    this.gateway.emitIncidenciaActualizada(incidencia);
    return incidencia;
  }

  async updateAtencion(id: number, dto: UpdateAtencionDto, alcance: Alcance, roles: string[] = []) {
    const actual = await this.findOne(id, alcance);
    this.assertPuedeCambiarMedio(actual.medioId, dto.medioId, roles);
    const incidencia = await this.prisma.incidencia.update({
      where: { id },
      data: {
        ...dto,
        atendidoEn: dto.atendidoEn ? new Date(dto.atendidoEn) : undefined,
      },
      include: INCLUDE_INCIDENCIA,
    });
    this.gateway.emitIncidenciaAtendida(incidencia);
    return incidencia;
  }

  async updateSerenos(id: number, serenosIds: number[], alcance: Alcance) {
    await this.findOne(id, alcance);
    await this.prisma.incidenciaSereno.deleteMany({ where: { incidenciaId: id } });
    if (serenosIds?.length) {
      await this.prisma.incidenciaSereno.createMany({
        data: (serenosIds ?? []).map((serenoId) => ({ incidenciaId: id, serenoId })),
        skipDuplicates: true,
      });
    }
    return this.findOne(id, alcance);
  }

  async remove(id: number, alcance: Alcance) {
    await this.findOne(id, alcance);
    const borrada = await this.prisma.incidencia.delete({ where: { id } });
    this.alBorrar?.(borrada);
    return borrada;
  }

  async getMetricasOperadores(alcance: Alcance, fechaInicio?: string, fechaFin?: string) {
    const todayLima = limaDate();
    const desde = limaStartOfDay(fechaInicio || todayLima);
    const hasta  = limaEndOfDay(fechaFin    || todayLima);

    const grupos = await this.prisma.$queryRaw<{ usuarioId: number | null; severidadId: number | null; situacionId: number | null; turno: Turno; total: number }[]>`
      SELECT "usuarioId", "severidadId", "situacionId", ${TURNO_SQL} AS turno, count(*)::int AS total
      FROM "incidencias"
      WHERE "registradoEn" BETWEEN ${desde} AND ${hasta} ${alcance.areaId ? Prisma.sql`AND "areaId" = ANY(${alcance.areaId.in})` : Prisma.empty}
      GROUP BY 1, 2, 3, 4`;

    if (!grupos.length) return { operadores: [], totalPeriodo: 0 };

    // Calcular días en el rango para promedio diario
    const diasRango = Math.max(1, Math.ceil((hasta.getTime() - desde.getTime()) / (1000 * 60 * 60 * 24)));

    // Agrupar por usuario
    const mapaUsuario = new Map<number, {
      total: number;
      porSeveridad: Record<number, number>;
      porSituacion: Record<number, number>;
      porTurno: { mañana: number; tarde: number; noche: number };
    }>();

    grupos.forEach(({ usuarioId, severidadId, situacionId, turno, total }) => {
      if (!usuarioId) return;
      if (!mapaUsuario.has(usuarioId)) {
        mapaUsuario.set(usuarioId, { total: 0, porSeveridad: {}, porSituacion: {}, porTurno: { mañana: 0, tarde: 0, noche: 0 } });
      }
      const entry = mapaUsuario.get(usuarioId)!;
      entry.total += total;
      if (severidadId) entry.porSeveridad[severidadId] = (entry.porSeveridad[severidadId] || 0) + total;
      if (situacionId) entry.porSituacion[situacionId] = (entry.porSituacion[situacionId] || 0) + total;
      entry.porTurno[turno] += total;
    });

    // Obtener datos de usuarios
    const usuarioIds = Array.from(mapaUsuario.keys());
    const [usuarios, severidades, situaciones] = await Promise.all([
      this.prisma.usuario.findMany({
        where: { id: { in: usuarioIds } },
        select: { id: true, nombres: true, apellidos: true, username: true },
      }),
      this.prisma.severidad.findMany({ select: { id: true, descripcion: true } }),
      this.prisma.estadoIncidencia.findMany({ select: { id: true, descripcion: true } }),
    ]);

    const sevMap  = Object.fromEntries(severidades.map((s) => [s.id, s.descripcion ?? 'Sin nombre']));
    const sitMap  = Object.fromEntries(situaciones.map((s) => [s.id, s.descripcion ?? 'Sin nombre']));
    const usuMap  = Object.fromEntries(usuarios.map((u) => [u.id, u]));

    const operadores = usuarioIds
      .map((uid) => {
        const entry = mapaUsuario.get(uid)!;
        const usuario = usuMap[uid];
        if (!usuario) return null;
        return {
          id: uid,
          nombres: usuario.nombres,
          apellidos: usuario.apellidos,
          username: usuario.username,
          total: entry.total,
          promedioDiario: parseFloat((entry.total / diasRango).toFixed(1)),
          porSeveridad: Object.entries(entry.porSeveridad).map(([id, count]) => ({ nombre: sevMap[Number(id)] || 'Desconocida', count })),
          porSituacion: Object.entries(entry.porSituacion).map(([id, count]) => ({ nombre: sitMap[Number(id)] || 'Desconocido', count })),
          porTurno: entry.porTurno,
        };
      })
      .filter((op): op is NonNullable<typeof op> => op !== null)
      .sort((a, b) => b.total - a.total);

    return {
      operadores,
      totalPeriodo: grupos.reduce((n, g) => n + g.total, 0),
      diasRango,
    };
  }

  async buscarCodigos(codigo?: string) {
    const where = codigo?.trim()
      ? { codigoIncidencia: { contains: codigo.trim(), mode: 'insensitive' as const } }
      : {};
    const data = await this.prisma.incidencia.findMany({
      where,
      orderBy: { registradoEn: 'desc' },
      take: 20,
      select: { id: true, codigoIncidencia: true, latitud: true, longitud: true },
    });
    return data;
  }

  /**
   * El prefijo sale de medio_reportes.codigo, no de un mapa en código: así,
   * crear o renombrar un medio desde el panel basta para que su prefijo
   * funcione, sin volver a tocar el backend.
   */
  private async prefijoDeMedio(medioId?: number): Promise<string> {
    if (!medioId) {
      throw new BadRequestException('Falta el medio de reporte: no se puede generar el código.');
    }
    const medio = await this.prisma.medioReporte.findUnique({
      where: { id: medioId },
      select: { codigo: true, descripcion: true },
    });
    if (!medio) {
      throw new BadRequestException(`El medio de reporte #${medioId} no existe.`);
    }
    const codigo = medio.codigo?.trim().toUpperCase();
    // Antes se caía a un prefijo 'I' silencioso y el INSERT fallaba después
    // por FK, quemando un número de secuencia sin dejar rastro del motivo.
    if (!codigo || !PREFIJO_VALIDO.test(codigo)) {
      throw new BadRequestException(
        `El medio "${medio.descripcion ?? medioId}" no tiene un código válido para generar el correlativo.`,
      );
    }
    return codigo;
  }

  /** El contador quedó atrás (p. ej. base restaurada): salta al último código que existe. */
  private async adelantarContador(repetido: string) {
    const serie = repetido.slice(0, -5); // prefijo + año; el correlativo tiene 5 cifras o más
    const [, prefijo, anio] = /^(.+?)(\d{4})\d*$/.exec(serie) ?? [];
    if (!prefijo) return;
    const seqName = `seq_incidencia_${prefijo}_${anio}`;
    await this.prisma.$queryRawUnsafe(
      `SELECT setval('"${seqName}"', GREATEST(nextval('"${seqName}"'), (
         SELECT max(substring("codigoIncidencia" from ${prefijo.length + 5})::bigint)
         FROM "incidencias" WHERE "codigoIncidencia" ~ '^${prefijo}${anio}[0-9]{5,9}$'
       )))::text`,
    );
  }

  async generarCodigo(medioId?: number): Promise<string> {
    const prefijo = await this.prefijoDeMedio(medioId);
    const anio = limaDate().slice(0, 4);
    const seqName = `seq_incidencia_${prefijo}_${anio}`;

    // Primer código del año: el candado evita que dos registros simultáneos choquen al crearla
    const [{ existe }] = await this.prisma.$queryRawUnsafe<[{ existe: boolean }]>(
      `SELECT to_regclass('"${seqName}"') IS NOT NULL AS existe`,
    );
    if (!existe) {
      await this.prisma.$transaction([
        this.prisma.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${seqName}'))`),
        this.prisma.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS "${seqName}" START 1`),
      ]);
    }

    const result = (await this.prisma.$queryRawUnsafe(
      `SELECT nextval('"${seqName}"')`,
    )) as [{ nextval: bigint }];

    const correlativo = result[0].nextval.toString().padStart(5, '0');
    return `${prefijo}${anio}${correlativo}`;
  }
}
