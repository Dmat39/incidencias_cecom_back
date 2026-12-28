import { ForbiddenException, Injectable, Logger, OnModuleInit, InternalServerErrorException, HttpException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import axios from 'axios';
import { point, booleanPointInPolygon, polygon, multiPolygon } from '@turf/turf';
import { PrismaService } from '../prisma/prisma.service';
import { areaPropia, type UsuarioSesion } from '../auth/alcance';
import { VECINOS, type Lugar } from '../auth/ambito';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { CreateIncidenciaDto } from '../incidencias/dto/create-incidencia.dto';
import { GestionateService } from '../gestionate/gestionate.service';
import { ESTADO_ACTIVO } from '../gestionate/personal';

/** Si la app ya dice dónde fue, no hay que preguntárselo: la alarma sale al instante */
export interface Punto { lat?: number; lng?: number }

const TAMANO_PAGINA = 1000;
const LISTA_VIGENTE_MS = 5000;

@Injectable()
export class PanicoAppService implements OnModuleInit {
  private readonly logger = new Logger(PanicoAppService.name);

  private readonly MEDIO_ID            = Number(process.env.PANICO_MEDIO_ID             ?? 9); // 9 = Botón de Pánico
  private readonly JURISDICCION_DEFAULT = Number(process.env.PANICO_JURISDICCION_DEFAULT_ID ?? 8);

  private geojsonFeatures: any[] = [];
  private jurisdiccionesDb: { id: number; nombre: string | null }[] = [];
  /** Casos de los que ya se avisó a las pantallas: sos-12, reporte-34 */
  readonly avisados = new Set<string>();
  private readonly listas = new Map<string, { hasta: number; datos: Promise<any[]> }>();
  private readonly lugares = new Map<string, { id: number; nombre: string } | null>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: IncidenciasGateway,
    private readonly incidenciasService: IncidenciasService,
    private readonly gestionate: GestionateService,
  ) {}

  async onModuleInit() {
    // Cargar GeoJSON de jurisdicciones (una sola vez al arrancar)
    try {
      const geojsonPath = join(process.cwd(), 'data', 'juridiccion.geojson');
      const raw = JSON.parse(readFileSync(geojsonPath, 'utf-8'));
      this.geojsonFeatures = raw?.features ?? [];
      this.logger.log(`GeoJSON cargado: ${this.geojsonFeatures.length} jurisdicciones`);
    } catch (e) {
      this.logger.warn(`No se pudo cargar juridiccion.geojson: ${e.message}`);
    }

    // Cargar lista de jurisdicciones de la DB
    try {
      this.jurisdiccionesDb = await this.prisma.jurisdiccion.findMany({
        select: { id: true, nombre: true },
        where: { habilitado: true },
      });
    } catch (e) {
      this.logger.warn(`No se pudo cargar jurisdicciones de DB: ${e.message}`);
    }
  }

  /** Detecta qué jurisdiccion contiene el punto (lat, lng) usando el GeoJSON. */
  detectarJurisdiccionId(lat: number, lng: number): number {
    if (!this.geojsonFeatures.length || !this.jurisdiccionesDb.length) {
      return this.JURISDICCION_DEFAULT;
    }

    const pt = point([lng, lat]); // GeoJSON es [lng, lat]

    for (const feat of this.geojsonFeatures) {
      const geom = feat?.geometry;
      if (!geom?.coordinates) continue;

      try {
        const dentro =
          geom.type === 'MultiPolygon'
            ? booleanPointInPolygon(pt, multiPolygon(geom.coordinates))
            : booleanPointInPolygon(pt, polygon(geom.coordinates));

        if (dentro) {
          const nombreGeo = (feat.properties?.name ?? '').toLowerCase().trim();
          // Buscar en DB por coincidencia de nombre (contiene o es igual)
          const match = this.jurisdiccionesDb.find((j) => {
            const nombreDb = (j.nombre ?? '').toLowerCase().trim();
            return nombreDb === nombreGeo || nombreDb.includes(nombreGeo) || nombreGeo.includes(nombreDb);
          });
          if (match) {
            this.logger.log(`Jurisdicción detectada: ${match.nombre} (id: ${match.id})`);
            return match.id;
          }
        }
      } catch {
        // Polígono inválido, continuar
      }
    }

    this.logger.log(`Coordenadas fuera de todas las jurisdicciones → default (${this.JURISDICCION_DEFAULT})`);
    return this.JURISDICCION_DEFAULT;
  }

  /** Recibe el webhook de panico-backend y emite el evento de nueva alerta al frontend */
  async procesarWebhookNuevaAlerta(alertaId: number, punto?: Punto) {
    this.avisados.add(`sos-${alertaId}`);
    this.olvidarLista();
    const lugar = await this.lugarDe(`alerts/${alertaId}`, punto);
    this.gateway.emitNuevaAlertaPanico(alertaId, { categoria: 'sos', origen: VECINOS, lugar });
    this.logger.log(`Webhook recibido: nueva alerta pánico #${alertaId} → jurisdicción ${lugar ?? 'sin determinar'}`);
  }

  /** Jurisdicción de una alerta o reporte de la app. No lanza errores: undefined = no se pudo averiguar. */
  async lugarDe(ruta: string, punto?: Punto): Promise<Lugar> {
    try {
      if (typeof punto?.lat === 'number' && typeof punto.lng === 'number') return this.jurisdiccionNombre(punto.lat, punto.lng)?.id ?? null;
      const { url, headers } = this.getPanicoBackendConfig();
      const { data } = await axios.get(`${url}/api/${ruta}`, { headers, timeout: 3000 });
      if (typeof data?.lat !== 'number' || typeof data?.lng !== 'number') return undefined;
      return this.jurisdiccionNombre(data.lat, data.lng)?.id ?? null;
    } catch (e: any) {
      this.logger.warn(`No se pudo ubicar ${ruta}, se avisa a todos los validadores: ${e.message}`);
      return undefined;
    }
  }

  /**
   * Registra la incidencia de una alerta SOS. Primero se guarda con su código y recién después
   * se cierra la alerta: si el guardado falla, la alerta sigue por validar.
   */
  async registrarIncidencia(alertaAppId: number, dto: CreateIncidenciaDto, usuario: { id: number; username: string; areaId: number }) {
    await this.incidenciasService.exigirSinIncidencia({ alertaAppId });

    const { url, headers } = this.getPanicoBackendConfig();
    try {
      await axios.get(`${url}/api/alerts/${alertaAppId}`, { headers, timeout: 8000 });
    } catch (err) {
      this.rethrowAxiosError(err);
    }

    const derivada = await this.prisma.derivacion.findFirst({
      where: { clase: 'sos', avisoId: alertaAppId, medio: 'AREA' }, orderBy: { id: 'desc' }, select: { areaId: true },
    });
    const autor = { id: usuario.id, areaId: derivada?.areaId ?? usuario.areaId };
    const incidencia = await this.incidenciasService.create({ ...dto, medioId: this.MEDIO_ID }, autor, alertaAppId);
    this.logger.log(`Incidencia ${incidencia.codigoIncidencia} creada desde la alerta SOS #${alertaAppId}`);
    this.gateway.emitCasoAsignado(
      { incidenciaId: incidencia.id, codigo: incidencia.codigoIncidencia!, area: incidencia.area.nombre, por: usuario.username }, incidencia.areaId,
    );

    // Si esto falla, la incidencia ya existe y la revisión periódica cierra la alerta
    await this.cerrarAlerta(alertaAppId, usuario.username).catch((e) =>
      this.logger.warn(`Alerta #${alertaAppId}: no se pudo cerrar en la app: ${e.message}`),
    );
    this.olvidarLista();
    this.gateway.emitAlertaPanicoActualizada({ panicAlertId: alertaAppId, estado: 'FINALIZADA', operadorNombre: usuario.username });
    return incidencia;
  }

  /** Solo cierra la alerta en la app; no cambia la situación de la incidencia, que recién empieza. */
  async cerrarAlerta(id: number, operadorRef?: string) {
    const { url, headers } = this.getPanicoBackendConfig();
    await axios.patch(`${url}/api/alerts/${id}/estado`, { estado: 'FINALIZADA', operadorRef }, { headers, timeout: 8000 });
  }

  /**
   * Todas las alertas o reportes de la app. Se guardan unos segundos porque varias
   * pantallas abiertas piden lo mismo; cualquier cambio de estado los descarta.
   */
  traerTodo<T>(ruta: 'alerts' | 'reportes', fecha?: string): Promise<T[]> {
    const clave = `${ruta}|${fecha ?? ''}`;
    const guardada = this.listas.get(clave);
    if (guardada && guardada.hasta > Date.now()) return guardada.datos;
    const datos = this.recorrerPaginas(ruta, fecha);
    this.listas.set(clave, { hasta: Date.now() + LISTA_VIGENTE_MS, datos });
    datos.catch(() => { if (this.listas.get(clave)?.datos === datos) this.listas.delete(clave); });
    return datos;
  }

  olvidarLista() {
    this.listas.clear();
  }

  private async recorrerPaginas(ruta: string, fecha?: string): Promise<any[]> {
    const { url, headers } = this.getPanicoBackendConfig();
    const filas = new Map<number, any>(); // por id: si llega algo nuevo entre páginas, las filas se corren
    try {
      for (let page = 1, paginas = 1; page <= paginas; page++) {
        const { data } = await axios.get(`${url}/api/${ruta}`, { headers, params: { page, limit: TAMANO_PAGINA, fecha }, timeout: 8000 });
        for (const f of data?.data ?? []) filas.set(f.id, f);
        paginas = data?.totalPages ?? 1;
      }
    } catch (err) {
      this.rethrowAxiosError(err);
    }
    return [...filas.values()];
  }

  /** Incidencia de cada alerta SOS que ya la tiene */
  async codigosDeAlertas() {
    const filas = await this.prisma.incidencia.findMany({
      where: { alertaAppId: { not: null } },
      select: { id: true, codigoIncidencia: true, alertaAppId: true },
    });
    return new Map(filas.map((i) => [i.alertaAppId!, { id: i.id, codigoIncidencia: i.codigoIncidencia ?? '' }]));
  }

  /** Alerta de la app con los nombres que usa el frontend */
  formatoAlerta(a: any, incidenciaCecom: { id: number; codigoIncidencia: string } | null) {
    return {
      id:                a.id,
      nombreReportante:  `${a.user?.nombres ?? ''} ${a.user?.apellidos ?? ''}`.trim() || null,
      telefonoReportante: a.user?.telefono ?? null,
      dniReportante:     a.user?.dni ?? null,
      latitud:           a.lat ?? null,
      longitud:          a.lng ?? null,
      direccion:         a.direccionAprox ?? null,
      registradoEn:      a.createdAt ?? null,
      estadoApp:         a.estado ?? null,
      operadorRef:       a.operadorRef ?? null,
      motivoCierre:      a.motivoCierre ?? null,
      situacion:         null,
      jurisdiccion:      this.jurisdiccionNombre(a.lat, a.lng),
      incidenciaCecom,
    };
  }

  /** Devuelve nombre de jurisdicción a partir de coordenadas (sin lanzar error) */
  jurisdiccionNombre(lat: number, lng: number): { id: number; nombre: string } | null {
    if (!lat || !lng) return null;
    const clave = `${lat},${lng}`; // un punto no cambia de zona: se calcula una sola vez
    const conocido = this.lugares.get(clave);
    if (conocido !== undefined) return conocido;
    try {
      const id = this.detectarJurisdiccionId(lat, lng);
      const jur = this.jurisdiccionesDb.find((j) => j.id === id);
      const lugar = jur ? { id: jur.id, nombre: jur.nombre ?? '' } : null;
      this.lugares.set(clave, lugar);
      return lugar;
    } catch {
      return null;
    }
  }

  getPanicoBackendConfig() {
    const url = process.env.PANICO_BACKEND_URL;
    const key = process.env.PANICO_SERENAZGO_API_KEY;
    if (!url || !key) {
      throw new InternalServerErrorException('PANICO_BACKEND_URL o PANICO_SERENAZGO_API_KEY no configurados en el servidor');
    }
    return { url, headers: { 'x-api-key': key } };
  }

  rethrowAxiosError(err: any): never {
    if (err?.response) {
      const body = err.response.data;
      // panico-backend usa 'mensaje' (español); APIs estándar usan 'message'
      const msg: string =
        typeof body === 'string'
          ? body
          : (body?.mensaje ?? body?.message ?? err.message ?? 'Error en panico-backend');
      throw new HttpException(msg, err.response.status);
    }
    throw new InternalServerErrorException(err?.message ?? 'Error al conectar con panico-backend');
  }

  async cambiarEstadoAlerta(panicAlertId: number, estado: string, operadorRef?: string, operadorNombre = 'Operador', motivo?: string) {
    const { url, headers } = this.getPanicoBackendConfig();
    let resultado: any;
    try {
      const { data } = await axios.patch(
        `${url}/api/alerts/${panicAlertId}/estado`,
        { estado, operadorRef: operadorRef ?? 'cecom-operador', motivo },
        { headers, timeout: 8000 },
      );
      resultado = data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }

    this.olvidarLista();

    // Sincronizar situacion de la incidencia CECOM antes de responder
    // (así el refetch del frontend ya encuentra el dato actualizado)
    try {
      await this.sincronizarSituacionCecom(panicAlertId, estado);
    } catch (e: any) {
      this.logger.warn(`No se pudo sincronizar situacion CECOM #${panicAlertId}: ${e.message}`);
    }

    // Notificar en tiempo real a todos los operadores conectados
    this.gateway.emitAlertaPanicoActualizada({ panicAlertId, estado, operadorNombre });

    return resultado;
  }

  private async sincronizarSituacionCecom(panicAlertId: number, estadoPanico: string) {
    const incidencia = await this.prisma.incidencia.findFirst({
      where: { alertaAppId: panicAlertId },
      select: { id: true, descripcion: true },
    });
    if (!incidencia) return;

    // Siempre actualizar la línea "Estado App: X" en la descripción
    const descActual = incidencia.descripcion ?? '';
    const nuevaDesc = descActual.includes('Estado App:')
      ? descActual.replace(/Estado App:[^\n]*/g, `Estado App: ${estadoPanico}`)
      : descActual + `\nEstado App: ${estadoPanico}`;

    // Intentar también mapear a situación interna CECOM (best-effort)
    const keywords: Record<string, string[]> = {
      ATENDIENDO: ['atendiend', 'proceso', 'curso'],
      FINALIZADA: ['atendid', 'finaliz', 'resolv'],
      FALSA:      ['falsa', 'descart', 'cerrad'],
      RECIBIDA:   ['recibid', 'pendiente', 'nuevo'],
    };
    const kws = keywords[estadoPanico] ?? [];
    let situacionId: number | undefined;
    if (kws.length) {
      const situaciones = await this.prisma.estadoIncidencia.findMany({
        where: { habilitado: true },
        select: { id: true, descripcion: true },
      });
      const match = situaciones.find((s) => {
        const d = (s.descripcion ?? '').toLowerCase();
        return kws.some((kw) => d.includes(kw));
      });
      if (match) situacionId = match.id;
    }

    await this.prisma.incidencia.update({
      where: { id: incidencia.id },
      data: {
        descripcion: nuevaDesc,
        ...(situacionId !== undefined ? { situacionId } : {}),
      },
    });

    this.logger.log(
      `Sync CECOM #${incidencia.id}: Estado App → ${estadoPanico}${situacionId ? `, situacionId → ${situacionId}` : ''}`,
    );
  }

  async bloquearUsuarioPorDni(dni: string, motivo: string, operadorRef: string, tipo = 'BLOQUEADO') {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch(
        `${url}/api/users/por-dni/${dni}/bloquear`,
        { tipo, motivo, operadorRef },
        { headers, timeout: 8000 },
      );

      // Cerrar las incidencias CECOM de este vecino (sin bloquear la respuesta)
      this.cerrarIncidenciasCecomPorDni(dni).catch((e) =>
        this.logger.warn(`cerrarIncidenciasCecomPorDni(${dni}): ${e.message}`),
      );

      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  /** Marca como FINALIZADA todas las incidencias CECOM del vecino bloqueado */
  private async cerrarIncidenciasCecomPorDni(dni: string) {
    const incidencias = await this.prisma.incidencia.findMany({
      where: {
        medioId: this.MEDIO_ID,
        descripcion: { contains: `DNI: ${dni}` },
        NOT: { descripcion: { contains: 'Estado App: FINALIZADA' } },
      },
      select: { id: true, descripcion: true },
    });
    if (!incidencias.length) return;

    // Intentar mapear a situación CECOM terminal
    const situaciones = await this.prisma.estadoIncidencia.findMany({
      where: { habilitado: true },
      select: { id: true, descripcion: true },
    });
    const terminal = situaciones.find((s) => {
      const d = (s.descripcion ?? '').toLowerCase();
      return d.includes('atendid') || d.includes('finaliz') || d.includes('cerrad');
    });

    for (const inc of incidencias) {
      const descActual = inc.descripcion ?? '';
      const nuevaDesc = descActual.includes('Estado App:')
        ? descActual.replace(/Estado App:[^\n]*/g, 'Estado App: FINALIZADA')
        : descActual + '\nEstado App: FINALIZADA';

      await this.prisma.incidencia.update({
        where: { id: inc.id },
        data: {
          descripcion: nuevaDesc,
          ...(terminal ? { situacionId: terminal.id } : {}),
        },
      });
    }
    this.logger.log(`Auto-cerradas ${incidencias.length} incidencias CECOM para DNI ${dni}`);
  }

  async desbloquearUsuario(usuarioId: number, operadorRef: string) {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch(
        `${url}/api/users/${usuarioId}/desbloquear?operadorRef=${encodeURIComponent(operadorRef)}`,
        {},
        { headers, timeout: 8000 },
      );
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async restablecerPassword(usuarioId: number): Promise<{ passwordTemporal: string }> {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch(
        `${url}/api/users/${usuarioId}/restablecer-password`, {}, { headers, timeout: 8000 },
      );
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async personalActivo(dni: string) {
    const p = await this.prisma.personal.findFirst({
      where: { dni, estado: ESTADO_ACTIVO },
      select: { cargo: true, subgerencia: true, area: { select: { nombre: true } } },
    });
    return p ? { activo: true, cargo: p.cargo, area: p.area?.nombre ?? p.subgerencia } : { activo: false };
  }

  async catalogoApp() {
    const tipos = await this.prisma.tipoCaso.findMany({
      where: { habilitado: true, subTipoCasos: { some: { habilitado: true } } },
      orderBy: { descripcion: 'asc' },
      select: { descripcion: true, subTipoCasos: { where: { habilitado: true }, orderBy: { descripcion: 'asc' }, select: { descripcion: true } } },
    });
    return tipos.map((t) => ({ tipo: t.descripcion, subtipos: t.subTipoCasos.map((s) => s.descripcion) }));
  }

  /** Quien no es admin solo gestiona al personal de su área. */
  private exigirMismaArea(areaId: number | null, user: UsuarioSesion) {
    const { areaId: permitida } = areaPropia(user);
    if (permitida !== undefined && areaId !== permitida) {
      throw new ForbiddenException('Esa persona es de otra área: solo un administrador puede gestionar su acceso');
    }
  }

  private async exigirPersonalDe(dni: string, user: UsuarioSesion) {
    const p = await this.prisma.personal.findUnique({ where: { dni }, select: { areaId: true } });
    this.exigirMismaArea(p?.areaId ?? null, user);
  }

  /** Cuentas de la app del trabajador, con sus datos actuales de Gestionate. */
  async listarPersonal(user: UsuarioSesion) {
    const { url, headers } = this.getPanicoBackendConfig();
    let cuentas: any[];
    try {
      ({ data: cuentas } = await axios.get(`${url}/api/users/personal`, { headers, timeout: 8000 }));
    } catch (err) {
      this.rethrowAxiosError(err);
    }
    const personal = new Map((await this.prisma.personal.findMany({
      where: { dni: { in: cuentas.map((c) => c.dni) } },
      select: { dni: true, nombres: true, apellidos: true, celular: true, correo: true, correoActualizado: true, cargo: true, subgerencia: true, estado: true, areaId: true, area: { select: { nombre: true } } },
    })).map((p) => [p.dni, p]));
    const { areaId: permitida } = areaPropia(user);
    return cuentas.flatMap((c) => {
      const p = personal.get(c.dni);
      if (permitida !== undefined && p?.areaId !== permitida) return [];
      return [{
        ...c,
        ...(p && { nombres: p.nombres, apellidos: p.apellidos, telefono: p.celular || c.telefono, cargo: p.cargo, area: p.area?.nombre ?? p.subgerencia, correo: p.correoActualizado ?? p.correo, correoActualizado: !!p.correoActualizado }),
        activoEnGestionate: p?.estado === ESTADO_ACTIVO,
      }];
    });
  }

  async movimientosPersonal(dni: string, user: UsuarioSesion) {
    await this.exigirPersonalDe(dni, user);
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.get(`${url}/api/users/personal/${encodeURIComponent(dni)}/movimientos`, { headers, timeout: 8000 });
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async cambiarAccesoPersonal(dni: string, accion: 'cerrar-sesion' | 'quitar-acceso', user: UsuarioSesion, motivo?: string) {
    await this.exigirPersonalDe(dni, user);
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch(
        `${url}/api/users/personal/${encodeURIComponent(dni)}/${accion}`,
        { operadorRef: user.username, ...(motivo?.trim() && { motivo: motivo.trim() }) },
        { headers, timeout: 8000 },
      );
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async generarCodigoPersonal(dni: string, user: UsuarioSesion): Promise<{ codigo: string; expiraEn: string; celular: string | null }> {
    const p = await this.gestionate.buscarPorDni(dni);
    this.exigirMismaArea(p.areaId, user);
    const area = (await this.personalActivo(dni)).area;
    const { celular } = await this.prisma.personal.findUniqueOrThrow({ where: { dni }, select: { celular: true } });
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.post(
        `${url}/api/users/personal/codigo`,
        { dni, nombres: p.nombres, apellidos: p.apellidos, cargo: p.cargo, area, telefono: celular ?? '', operadorRef: user.username },
        { headers, timeout: 8000 },
      );
      return { ...data, celular };
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async listarUsuariosApp() {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.get(`${url}/api/users`, { headers, timeout: 8000 });
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }

  async historialBloqueosUsuario(usuarioId: number) {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.get(`${url}/api/users/${usuarioId}/bloqueos`, { headers, timeout: 8000 });
      return data;
    } catch (err) {
      this.rethrowAxiosError(err);
    }
  }
}
