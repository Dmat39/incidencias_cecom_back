import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { alcanza, OTRAS_AREAS, VECINOS, type Aviso } from '../auth/ambito';
import type { UsuarioSesion } from '../auth/alcance';
import { PrismaService } from '../prisma/prisma.service';
import { PanicoAppService } from './panico-app.service';
import type { EstadoReporte, HistorialAppDto, Registro } from './reportes-app.controller';
import { ABIERTOS, IndiceCasosService, type AlertaRemota, type Caso, type Clase, type Detalle } from './indice-casos.service';
import { ReportesAppService, conCodigo } from './reportes-app.service';

/** El botón SOS cuenta como un tipo más dentro de Emergencias. */
export const SUBTIPO_SOS = 'SOS';

export type { Clase };

const MIN_MOTIVO = 5;

const NOMBRE_VECINOS = 'Vecinos';
const NOMBRE_OTRAS = 'Otras áreas';

/** El vecino y el trabajador escriben el mismo caso distinto (mayúsculas, tildes): se cuentan juntos. */
const clave = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

const claves = new Map<string, string>();
/** Los subtipos salen de un catálogo: cada texto se convierte una sola vez */
const claveDe = (s: string) => {
  let c = claves.get(s);
  if (c === undefined) claves.set(s, (c = clave(s)));
  return c;
};

const DESCARTADOS = ['FALSA', 'CERRADO'];
const registroDe = ({ incidencia, estado }: Caso): Registro =>
  incidencia ? 'con_codigo' : ABIERTOS.includes(estado) ? 'por_validar' : DESCARTADOS.includes(estado) ? 'descartado' : 'sin_codigo';
const DIA_MS = 24 * 60 * 60_000;
/** Días en hora de Lima, que no tiene horario de verano */
const inicioDia = (dia: string) => Date.parse(`${dia}T00:00:00-05:00`);
const entre = (desde?: string, hasta?: string) => {
  const [a, b] = [desde ? inicioDia(desde) : -Infinity, hasta ? inicioDia(hasta) + DIA_MS : Infinity];
  return ({ fecha }: Caso) => fecha >= a && fecha < b;
};
const MAX_RESULTADOS = 30;
const CONCILIAR_CADA_MS = Number(process.env.PANICO_CONCILIAR_MS ?? 2 * 60 * 1000);

export type Fila = ReturnType<HistorialAppService['fila']>;

/** Lista única de lo que llegó de la app (SOS y reportes) y si terminó o no en Registro general. */
@Injectable()
export class HistorialAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HistorialAppService.name);
  private reloj?: NodeJS.Timeout;
  /** Varias personas miran lo mismo a la vez: mientras no cambie ningún caso, se calcula una sola vez */
  private readonly resultados = new Map<string, unknown>();
  private version = -1;

  constructor(
    private readonly indice: IndiceCasosService,
    private readonly panico: PanicoAppService,
    private readonly reportes: ReportesAppService,
    private readonly prisma: PrismaService,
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

  private recordar<T>(clave: string, calcular: () => T): T {
    if (this.version !== this.indice.version || this.resultados.size > MAX_RESULTADOS) {
      this.resultados.clear();
      this.version = this.indice.version;
    }
    if (!this.resultados.has(clave)) this.resultados.set(clave, calcular());
    return this.resultados.get(clave) as T;
  }

  private origenDe({ clase, esPersonal, area }: Caso) {
    if (clase === 'sos' || !esPersonal) return { codigo: VECINOS, nombre: NOMBRE_VECINOS };
    return this.indice.areas.find((a) => a.nombre === area) ?? { codigo: OTRAS_AREAS, nombre: NOMBRE_OTRAS };
  }

  private derivadaA({ derivada }: Caso) {
    return derivada ? this.indice.todasLasAreas.find((a) => a.id === derivada.areaId) ?? null : null;
  }

  /** Lo derivado cuenta donde se atiende ahora */
  private grupoDe(c: Caso) {
    return (this.derivadaA(c) ?? this.origenDe(c)).nombre;
  }

  private avisoDe(c: Caso): Aviso {
    return {
      categoria: c.clase === 'sos' ? 'sos' : c.categoria, origen: (this.derivadaA(c) ?? this.origenDe(c)).codigo,
      lugar: c.lugar?.id ?? null, rolId: c.derivada?.rolId,
    };
  }

  /** Todo lo que llegó y le toca a este usuario según su rol, primero lo más reciente. */
  private visibles({ ambitos }: UsuarioSesion) {
    return this.recordar(`v|${JSON.stringify(ambitos)}`, () => this.indice.todos().filter((c) => alcanza(ambitos, this.avisoDe(c))));
  }

  /** El caso como lo ve la pantalla */
  fila(c: Caso, d: Detalle) {
    const comun = { fecha: d.createdAt, origen: this.origenDe(c).nombre, registro: registroDe(c), aviso: this.avisoDe(c) };
    const derivadaA = this.derivadaA(c)?.nombre ?? null;
    if (c.clase === 'sos') {
      return {
        clase: 'sos' as const, ...comun, categoria: 'emergencia', subtipo: SUBTIPO_SOS,
        dato: { ...this.panico.formatoAlerta(d as AlertaRemota, c.incidencia, c.lugar), derivadaA },
      };
    }
    const r = d as Detalle<'reporte'>;
    return {
      clase: 'reporte' as const, ...comun, categoria: r.categoria, subtipo: r.subtipo,
      dato: { ...r, jurisdiccion: c.lugar, incidenciaCecom: c.incidencia, derivadaA },
    };
  }

  private async filas(casos: Caso[]) {
    return (await this.indice.conDetalle(casos)).map(({ caso, detalle }) => this.fila(caso, detalle));
  }

  /** Un solo caso, si a este usuario le toca; si no, responde igual que si no existiera. */
  async exigirVisible(clase: Clase, id: number, user: UsuarioSesion): Promise<Fila> {
    await this.indice.alDia();
    if (!this.indice.buscar(clase, id)) {
      this.panico.olvidarLista(); // pudo llegar hace un instante
      await this.indice.alDia();
    }
    const caso = this.indice.buscar(clase, id);
    const [fila] = caso && alcanza(user.ambitos, this.avisoDe(caso)) ? await this.filas([caso]) : [];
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

  /** Resumen de Validación general para el panel: por categoría, por quién lo atiende y por zona. */
  async stats(user: UsuarioSesion, desde?: string, hasta?: string) {
    await this.indice.alDia();
    const { areas } = this.indice;
    const todo = this.visibles(user);
    const enPeriodo = todo.filter(entre(desde, hasta));

    const vacio = () => ({ total: 0, derivados: 0, por_validar: 0, con_codigo: 0, sin_codigo: 0, descartado: 0 });
    // Las áreas salen de la base: una subgerencia nueva aparece sola
    const leToca = (codigo: string) => user.ambitos.some((a) => !a.origenes.length || a.origenes.includes(codigo));
    const grupos = new Map([{ codigo: VECINOS, nombre: NOMBRE_VECINOS }, ...areas].filter((a) => leToca(a.codigo)).map((a) => [a.nombre, vacio()]));
    const categorias = { emergencia: 0, incidente: 0, otros: 0 };
    const zonas = new Map<string, number>();
    let sos = 0;
    for (const c of enPeriodo) {
      const nombre = this.grupoDe(c);
      const g = grupos.get(nombre) ?? vacio();
      g.total++;
      g[registroDe(c)]++;
      if (this.derivadaA(c)) g.derivados++;
      grupos.set(nombre, g);
      if (c.clase === 'sos') sos++;
      categorias[c.categoria as keyof typeof categorias]++;
      if (c.lugar) zonas.set(c.lugar.nombre, (zonas.get(c.lugar.nombre) ?? 0) + 1);
    }
    return {
      total: enPeriodo.length,
      // Lo que falta validar no depende del periodo: lo antiguo también espera
      porValidar: this.indice.sinCerrar().filter((c) => !c.incidencia && alcanza(user.ambitos, this.avisoDe(c))).length,
      sos,
      categorias,
      grupos: [...grupos].map(([nombre, g]) => ({ nombre, ...g })),
      zonas: [...zonas].map(([nombre, total]) => ({ nombre, total })).sort((a, b) => b.total - a.total).slice(0, 6),
    };
  }

  /** Para el mapa: los casos desde ese día que se enviaron a alguna subgerencia. */
  async enSubgerencias(user: UsuarioSesion, desde: string) {
    await this.indice.alDia();
    const dia = new Date(inicioDia(desde));
    const enviados = await this.prisma.derivacion.findMany({
      // Un caso no se pudo derivar antes de llegar
      where: { subgerenciaId: { not: null }, estado: { not: 'FALLIDO' }, createdAt: { gte: dia } },
      distinct: ['clase', 'avisoId', 'subgerenciaId'],
      select: { clase: true, avisoId: true, subgerenciaId: true },
    });
    const puntos = new Map<Caso, number[]>();
    for (const e of enviados) {
      const c = this.indice.buscar(e.clase as Clase, e.avisoId);
      if (!c || c.fecha < dia.getTime() || !alcanza(user.ambitos, this.avisoDe(c))) continue;
      puntos.set(c, [...(puntos.get(c) ?? []), e.subgerenciaId!]);
    }
    return [...puntos].map(([c, subgerencias]) => ({
      clase: c.clase, id: c.id, lat: c.lat, lng: c.lng, fecha: new Date(c.fecha).toISOString(),
      subtipo: c.clase === 'sos' ? SUBTIPO_SOS : c.subtipo, registro: registroDe(c), incidencia: c.incidencia, subgerencias,
    }));
  }

  async listar({ page, limit, ...q }: HistorialAppDto, user: UsuarioSesion) {
    await this.indice.alDia();
    const { elegidos, ...cuentas } = this.recordar(`l|${JSON.stringify([user.ambitos, q])}`, () => this.contar(q, user));
    return {
      data: await this.filas(elegidos.slice((page - 1) * limit, page * limit)),
      total: elegidos.length,
      page,
      limit,
      totalPages: Math.ceil(elegidos.length / limit),
      ...cuentas,
    };
  }

  private contar(q: Omit<HistorialAppDto, 'page' | 'limit'>, user: UsuarioSesion) {
    const enPeriodo = entre(q.fecha ?? q.desde, q.fecha ?? q.hasta);
    const subtipo = q.subtipo && clave(q.subtipo);
    const subtipoDe = (c: Caso) => (c.clase === 'sos' ? SUBTIPO_SOS : c.subtipo);

    // Cada grupo de conteos ignora su propio filtro, para ver cuánto hay en las demás opciones
    const conteos = new Map<string, { categoria: string; subtipo: string; total: number }>();
    const porRegistro: Record<Registro, number> = { por_validar: 0, con_codigo: 0, sin_codigo: 0, descartado: 0 };
    const porOrigen = new Map([NOMBRE_VECINOS, ...this.indice.areas.map((a) => a.nombre)].map((o) => [o, 0]));
    const elegidos: Caso[] = [];
    for (const c of this.visibles(user)) {
      if (!enPeriodo(c) || (q.zona && c.lugar?.nombre !== q.zona) || (q.derivados && !this.derivadaA(c))) continue;
      const [registro, grupo, texto] = [registroDe(c), this.grupoDe(c), subtipoDe(c)];
      const enTipo = (!q.categoria || c.categoria === q.categoria) && (!subtipo || claveDe(texto) === subtipo);
      const enRegistro = !q.registro || registro === q.registro;
      if (enTipo && enRegistro) porOrigen.set(grupo, (porOrigen.get(grupo) ?? 0) + 1);
      if (q.origen && grupo !== q.origen) continue;
      if (enTipo) porRegistro[registro]++;
      if (!enRegistro) continue;
      if (enTipo) elegidos.push(c);
      const k = `${c.categoria}|${claveDe(texto)}`;
      let n = conteos.get(k);
      if (!n) conteos.set(k, (n = { categoria: c.categoria, subtipo: texto, total: 0 }));
      n.total++;
      if (texto > n.subtipo) n.subtipo = texto; // el mismo texto siempre, venga primero uno u otro
    }
    return {
      elegidos,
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
    await this.indice.repasar();
    for (const c of this.indice.todos()) {
      if (!c.incidencia) continue;
      const codigo = c.incidencia.codigoIncidencia;
      if (c.clase === 'sos') {
        if (!ABIERTOS.includes(c.estado)) continue;
        await this.panico.cerrarAlerta(c.id)
          .then(() => this.logger.log(`Alerta #${c.id} cerrada: ya tenía la incidencia ${codigo}`))
          .catch((e) => this.logger.warn(`Alerta #${c.id}: sigue sin cerrarse en la app: ${e.message}`));
        this.panico.olvidarLista();
        continue;
      }
      const estado = c.estado as EstadoReporte;
      if (!codigo || (c.codigoApp === codigo && conCodigo(estado) === estado)) continue;
      await this.reportes.cambiarEstado(c.id, conCodigo(estado), c.operadorRef ?? undefined, codigo)
        .then(() => this.logger.log(`Reporte #${c.id}: la app recibió su código ${codigo}`))
        .catch((e) => this.logger.warn(`Reporte #${c.id}: la app sigue sin su código: ${e.message}`));
    }
  }
}
