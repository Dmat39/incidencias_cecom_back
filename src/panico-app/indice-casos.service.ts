import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import axios from 'axios';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { PrismaService } from '../prisma/prisma.service';
import { PanicoAppService } from './panico-app.service';
import type { ReporteRemoto } from './reportes-app.service';

export type Clase = 'sos' | 'reporte';
export interface Incidencia { id: number; codigoIncidencia: string }

/** Lo mínimo de cada caso para filtrar y contar. Lo demás se pide solo de los que se van a mostrar. */
export interface Caso {
  clase: Clase;
  id: number;
  fecha: number;
  actualizado: number;
  estado: string;
  operadorRef: string | null;
  categoria: string;
  subtipo: string;
  esPersonal: boolean;
  /** Área del trabajador, tal como la envió la app */
  area: string | null;
  /** Código que ya conoce la app */
  codigoApp: string | null;
  lat: number;
  lng: number;
  lugar: { id: number; nombre: string } | null;
  incidencia: Incidencia | null;
  derivada: { areaId: number; rolId: number | null } | null;
}

interface Cambio {
  id: number; estado: string; operadorRef: string | null; lat: number; lng: number; createdAt: string; updatedAt: string;
  categoria?: string; subtipo?: string; esPersonal?: boolean; area?: string | null; codigoIncidencia?: string | null;
}
/** Alerta SOS como la entrega la app */
export interface AlertaRemota {
  id: number; lat: number; lng: number; direccionAprox: string | null; estado: string; operadorRef: string | null;
  motivoCierre: string | null; createdAt: string; updatedAt: string;
  user: { nombres: string; apellidos: string; dni: string; telefono: string; estado?: string };
}
export type Detalle<C extends Clase = Clase> = C extends 'sos' ? AlertaRemota : ReporteRemoto & { updatedAt: string };

export const ABIERTOS = ['RECIBIDA', 'ATENDIENDO', 'RECIBIDO', 'EN_ATENCION'];

const VIGENTE_MS = 5000;
const POR_PEDIDO = 5000;
const IDS_POR_PEDIDO = 200;
const MAX_DETALLES = 1000;
/** El teléfono o el nombre de la persona pueden cambiar sin que cambie su caso */
const DETALLE_VIGENTE_MS = 60_000;
/** Una fila se puede guardar un instante después que otra posterior: se vuelve a mirar un poco hacia atrás */
const REPASO_MS = 5000;
const REPASO_IDS = 200;
const REPASO_LARGO_MS = 60 * 60_000;

const RUTA: Record<Clase, { base: string; varios: string }> = {
  sos: { base: 'alerts', varios: 'varias' }, reporte: { base: 'reportes', varios: 'varios' },
};
export const claveCaso = (clase: Clase, id: number) => `${clase}-${id}`;

/**
 * Índice en memoria de todo lo que llegó de las apps. Se llena una vez al arrancar y después solo
 * pide lo que cambió, así una consulta cuesta lo mismo con cien casos que con cien mil.
 */
@Injectable()
export class IndiceCasosService implements OnApplicationBootstrap {
  private readonly logger = new Logger(IndiceCasosService.name);
  private readonly casos = new Map<string, Caso>();
  private readonly abiertos = new Set<string>();
  private readonly detalles = new Map<string, { hasta: number; detalle: Detalle }>();
  private readonly codigos: Record<Clase, Map<number, Incidencia>> = { sos: new Map(), reporte: new Map() };
  private readonly derivadas = new Map<string, NonNullable<Caso['derivada']>>();
  private readonly cursor: Partial<Record<Clase, Date>> = {};
  /** Los mismos textos se repiten miles de veces: se guarda uno solo de cada uno */
  private readonly textos = new Map<string, string>();
  private ultimaIncidencia = 0;
  private ultimaDerivacion = 0;
  private lista: Caso[] | null = null;
  private hasta = 0;
  private vistos = -1;
  private cuentasVistas = 0;
  private enCurso?: Promise<void>;
  /** Cambia cada vez que cambia algún caso */
  version = 0;
  /** También las deshabilitadas: pudieron recibir casos antes */
  todasLasAreas: { id: number; codigo: string; nombre: string; habilitado: boolean }[] = [];
  areas: { id: number; codigo: string; nombre: string; habilitado: boolean }[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly panico: PanicoAppService,
    private readonly incidencias: IncidenciasService,
    private readonly gateway: IncidenciasGateway,
  ) {}

  /** Después de cargar las jurisdicciones: cada caso guarda la suya */
  onApplicationBootstrap() {
    this.incidencias.alBorrar = ({ alertaAppId, reporteAppId }) => {
      if (alertaAppId) this.ponerCodigo('sos', alertaAppId, null);
      if (reporteAppId) this.ponerCodigo('reporte', reporteAppId, null);
    };
    // Al eliminar un rol, lo que se le había derivado queda para toda el área
    this.gateway.alCambiarRoles = () => void this.traerDerivaciones(0)
      .catch((e) => this.logger.warn(`No se repasaron las derivaciones: ${e.message}`));
    // Si la app todavía no responde, se llena con la primera consulta
    this.alDia().catch((e) => this.logger.warn(`El índice de casos se llenará al conectar con la app: ${e.message}`));
  }

  /** Deja el índice con lo último. Si algo cambió mientras se actualizaba, se repite. */
  async alDia() {
    while (this.vistos !== this.panico.cambios || Date.now() > this.hasta) {
      this.enCurso ??= this.actualizar().finally(() => { this.enCurso = undefined; });
      await this.enCurso;
    }
  }

  private async actualizar() {
    const cambios = this.panico.cambios;
    if (this.cuentasVistas !== this.panico.cuentas) {
      this.cuentasVistas = this.panico.cuentas;
      this.detalles.clear();
    }
    const [areas] = await Promise.all([
      this.prisma.area.findMany({ orderBy: { id: 'asc' }, select: { id: true, codigo: true, nombre: true, habilitado: true } }),
      this.traerCodigos(),
      this.traerDerivaciones(),
    ]);
    if (JSON.stringify(areas) !== JSON.stringify(this.todasLasAreas)) {
      this.todasLasAreas = areas;
      this.areas = areas.filter((a) => a.habilitado);
      this.version++;
    }
    await Promise.all([this.traerCambios('sos'), this.traerCambios('reporte')]);
    this.vistos = cambios;
    this.hasta = Date.now() + VIGENTE_MS;
  }

  private async traerCambios(clase: Clase, repaso = REPASO_MS) {
    const punto = this.cursor[clase];
    let desde = punto && new Date(punto.getTime() - repaso).toISOString();
    for (let id = 0; ;) {
      const filas = await this.pedir<Cambio[]>(`${RUTA[clase].base}/cambios`, { desde, id, limit: POR_PEDIDO });
      for (const f of filas) this.anotar(clase, f);
      const ultima = filas.at(-1);
      // Nunca más allá de ahora: un reloj adelantado haría perder los cambios siguientes
      if (ultima) this.cursor[clase] = new Date(Math.min(Date.parse(ultima.updatedAt), Date.now()));
      if (!ultima || filas.length < POR_PEDIDO) return;
      desde = ultima.updatedAt;
      id = ultima.id;
    }
  }

  private anotar(clase: Clase, f: Cambio) {
    const clave = claveCaso(clase, f.id);
    const actualizado = Date.parse(f.updatedAt);
    const antes = this.casos.get(clave);
    // Dos cambios pueden caer en el mismo milisegundo: con la misma hora se compara lo que cambia
    if (antes && (antes.actualizado > actualizado || (antes.actualizado === actualizado && antes.estado === f.estado
      && antes.operadorRef === f.operadorRef && antes.codigoApp === (f.codigoIncidencia ?? null)))) return;
    const caso: Caso = antes ?? {
      clase, id: f.id, fecha: Date.parse(f.createdAt), lat: f.lat, lng: f.lng,
      lugar: this.panico.jurisdiccionNombre(f.lat, f.lng),
      incidencia: this.codigos[clase].get(f.id) ?? null, derivada: this.derivadas.get(clave) ?? null,
      categoria: '', subtipo: '', esPersonal: false, area: null, codigoApp: null, actualizado, estado: '', operadorRef: null,
    };
    Object.assign(caso, {
      actualizado, estado: this.texto(f.estado), operadorRef: this.texto(f.operadorRef),
      categoria: this.texto(f.categoria ?? 'emergencia'), subtipo: this.texto(f.subtipo ?? ''),
      esPersonal: !!f.esPersonal, area: this.texto(f.area), codigoApp: f.codigoIncidencia ?? null,
    });
    if (!antes) {
      this.casos.set(clave, caso);
      this.lista = null;
    }
    if (ABIERTOS.includes(caso.estado)) this.abiertos.add(clave);
    else this.abiertos.delete(clave);
    this.version++;
  }

  private texto<T extends string | null | undefined>(t: T): T {
    if (!t) return t;
    const igual = this.textos.get(t);
    if (igual !== undefined) return igual as T;
    this.textos.set(t, t);
    return t;
  }

  private async traerCodigos(desde = this.ultimaIncidencia - REPASO_IDS) {
    const filas = await this.prisma.incidencia.findMany({
      where: { id: { gt: desde }, OR: [{ alertaAppId: { not: null } }, { reporteAppId: { not: null } }] },
      orderBy: { id: 'asc' },
      select: { id: true, codigoIncidencia: true, alertaAppId: true, reporteAppId: true },
    });
    for (const i of filas) {
      this.ultimaIncidencia = Math.max(this.ultimaIncidencia, i.id);
      const [clase, aviso]: [Clase, number] = i.alertaAppId ? ['sos', i.alertaAppId] : ['reporte', i.reporteAppId!];
      const antes = this.codigos[clase].get(aviso);
      if (antes?.id === i.id && antes.codigoIncidencia === (i.codigoIncidencia ?? '')) continue;
      this.ponerCodigo(clase, aviso, { id: i.id, codigoIncidencia: i.codigoIncidencia ?? '' });
    }
    return filas;
  }

  private ponerCodigo(clase: Clase, id: number, incidencia: Incidencia | null) {
    if (incidencia) this.codigos[clase].set(id, incidencia);
    else this.codigos[clase].delete(id);
    const caso = this.casos.get(claveCaso(clase, id));
    if (caso) caso.incidencia = incidencia;
    this.version++;
  }

  private async traerDerivaciones(desde = this.ultimaDerivacion - REPASO_IDS) {
    const filas = await this.prisma.derivacion.findMany({
      where: { medio: 'AREA', id: { gt: desde } }, orderBy: { id: 'asc' },
      select: { id: true, clase: true, avisoId: true, areaId: true, rolId: true },
    });
    for (const d of filas) { // queda la última
      this.ultimaDerivacion = Math.max(this.ultimaDerivacion, d.id);
      const clave = claveCaso(d.clase as Clase, d.avisoId);
      const antes = this.derivadas.get(clave);
      if (antes?.areaId === d.areaId && antes?.rolId === d.rolId) continue;
      const derivada = { areaId: d.areaId!, rolId: d.rolId };
      this.derivadas.set(clave, derivada);
      const caso = this.casos.get(clave);
      if (caso) caso.derivada = derivada;
      this.version++;
    }
  }

  /** Red de seguridad: vuelve a mirar la última hora de la app, y todo lo que se guarda en CECOM. */
  async repasar() {
    await this.alDia();
    await this.contarEnApp();
    await Promise.all([this.traerCambios('sos', REPASO_LARGO_MS), this.traerCambios('reporte', REPASO_LARGO_MS)]);
    await this.traerDerivaciones(0);
    const conCodigo = await this.prisma.incidencia.aggregate({ _count: { alertaAppId: true, reporteAppId: true } });
    if (conCodigo._count.alertaAppId === this.codigos.sos.size && conCodigo._count.reporteAppId === this.codigos.reporte.size) return;
    const vigentes = new Set((await this.traerCodigos(0)).map((i) => i.id));
    for (const clase of ['sos', 'reporte'] as const) {
      for (const [aviso, i] of this.codigos[clase]) if (!vigentes.has(i.id)) this.ponerCodigo(clase, aviso, null);
    }
  }

  /** Si la app ya no tiene los mismos casos (se borraron o se restauró su base), se llena de nuevo. */
  private async contarEnApp() {
    const aqui = this.casos.size; // antes de contar: lo que llegue mientras tanto no es una diferencia
    const hay = await Promise.all((['sos', 'reporte'] as const).map(async (clase) =>
      (await this.pedir<{ total: number }>(RUTA[clase].base, { page: 1, limit: 1 })).total));
    if (hay[0] + hay[1] >= aqui) return;
    this.logger.warn(`La app tiene ${hay[0] + hay[1]} casos y aquí había ${aqui}: se vuelve a llenar el índice`);
    this.casos.clear();
    this.abiertos.clear();
    this.detalles.clear();
    this.lista = null;
    this.version++;
    delete this.cursor.sos;
    delete this.cursor.reporte;
  }

  /** Está en la app y ya no espera a nadie */
  cerrado(clave: string) {
    return this.casos.has(clave) && !this.abiertos.has(clave);
  }

  buscar(clase: Clase, id: number) {
    return this.casos.get(claveCaso(clase, id));
  }

  /** Lo que nadie ha cerrado en la app. Son pocos, aunque el historial sea muy largo. */
  sinCerrar(): Caso[] {
    return [...this.abiertos].map((k) => this.casos.get(k)!);
  }

  /** Todos, primero lo más reciente */
  todos(): readonly Caso[] {
    this.lista ??= [...this.casos.values()].sort((a, b) => b.fecha - a.fecha);
    return this.lista;
  }

  /** Datos completos de estos casos, en el mismo orden. Se guardan mientras el caso no cambie. */
  async conDetalle(casos: Caso[]): Promise<{ caso: Caso; detalle: Detalle }[]> {
    const listos = new Map<Caso, Detalle>();
    const guardado = (c: Caso) => {
      const d = this.detalles.get(claveCaso(c.clase, c.id));
      return d && d.hasta > Date.now() && Date.parse(d.detalle.updatedAt) >= c.actualizado ? d.detalle : undefined;
    };
    const faltan: Record<Clase, Caso[]> = { sos: [], reporte: [] };
    for (const c of casos) {
      const d = guardado(c);
      if (d) listos.set(c, d);
      else faltan[c.clase].push(c);
    }
    const pedidos: Promise<void>[] = [];
    for (const clase of ['sos', 'reporte'] as const) {
      for (let i = 0; i < faltan[clase].length; i += IDS_POR_PEDIDO) {
        const grupo = faltan[clase].slice(i, i + IDS_POR_PEDIDO);
        pedidos.push(this.pedir<Detalle[]>(`${RUTA[clase].base}/${RUTA[clase].varios}`, { ids: grupo.map((c) => c.id).join() }).then((filas) => {
          const porId = new Map(filas.map((f) => [f.id, f]));
          for (const c of grupo) {
            const d = porId.get(c.id);
            if (!d) continue;
            listos.set(c, d);
            const clave = claveCaso(clase, c.id);
            this.detalles.delete(clave); // vuelve a entrar como el más reciente
            this.detalles.set(clave, { hasta: Date.now() + DETALLE_VIGENTE_MS, detalle: d });
          }
        }));
      }
    }
    await Promise.all(pedidos);
    for (const clave of this.detalles.keys()) {
      if (this.detalles.size <= MAX_DETALLES) break;
      this.detalles.delete(clave);
    }
    return casos.flatMap((caso) => {
      const detalle = listos.get(caso);
      return detalle ? [{ caso, detalle }] : [];
    });
  }

  private async pedir<T>(ruta: string, params: object): Promise<T> {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    try {
      return (await axios.get<T>(`${url}/api/${ruta}`, { headers, params, timeout: 8000 })).data;
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }
  }
}
