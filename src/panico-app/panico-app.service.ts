import { ForbiddenException, Injectable, Logger, OnModuleInit, InternalServerErrorException, HttpException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import axios from 'axios';
import { bbox, booleanPointInPolygon, multiPolygon, point, polygon } from '@turf/turf';
import type { Feature, MultiPolygon, Polygon } from 'geojson';
import { PrismaService } from '../prisma/prisma.service';
import { areaPropia, type UsuarioSesion } from '../auth/alcance';
import { VECINOS, type Lugar } from '../auth/ambito';
import type { ListarUsuariosAppDto } from './dto/listar-usuarios-app.dto';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { CreateIncidenciaDto } from '../incidencias/dto/create-incidencia.dto';
import { TIPOS_COMUNES } from '../catalogos/catalogos.service';
import { GestionateService } from '../gestionate/gestionate.service';
import { ESTADO_ACTIVO } from '../gestionate/personal';
import type { AlertaRemota } from './indice-casos.service';

/** Si la app ya dice dónde fue, no hay que preguntárselo: la alarma sale al instante */
export interface Punto { lat?: number; lng?: number }

interface Zona { nombre: string; borde: Feature<Polygon | MultiPolygon>; caja: number[] }

@Injectable()
export class PanicoAppService implements OnModuleInit {
  private readonly logger = new Logger(PanicoAppService.name);

  private readonly MEDIO_ID            = Number(process.env.PANICO_MEDIO_ID             ?? 9); // 9 = Botón de Pánico
  private readonly JURISDICCION_DEFAULT = Number(process.env.PANICO_JURISDICCION_DEFAULT_ID ?? 8);

  private zonas: Zona[] = [];
  private jurisdiccionesDb: { id: number; nombre: string | null }[] = [];
  /** Casos de los que ya se avisó a las pantallas: sos-12, reporte-34 */
  readonly avisados = new Set<string>();
  /** Sube con cada cambio en los casos y en las cuentas de la app: lo que se guardó de antes ya no vale */
  cambios = 0;
  cuentas = 0;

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
      for (const { geometry, properties } of raw?.features ?? []) {
        if (!geometry?.coordinates) continue;
        try {
          const borde = geometry.type === 'MultiPolygon' ? multiPolygon(geometry.coordinates) : polygon(geometry.coordinates);
          this.zonas.push({ nombre: (properties?.name ?? '').toLowerCase().trim(), borde, caja: bbox(borde) });
        } catch {
          this.logger.warn(`Polígono inválido en juridiccion.geojson: ${properties?.name}`);
        }
      }
      this.logger.log(`GeoJSON cargado: ${this.zonas.length} jurisdicciones`);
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
    const pt = point([lng, lat]); // GeoJSON es [lng, lat]
    for (const { nombre, borde, caja: [oeste, sur, este, norte] } of this.zonas) {
      if (lng < oeste || lng > este || lat < sur || lat > norte || !booleanPointInPolygon(pt, borde)) continue;
      // Buscar en DB por coincidencia de nombre (contiene o es igual)
      const match = this.jurisdiccionesDb.find((j) => {
        const nombreDb = (j.nombre ?? '').toLowerCase().trim();
        return nombreDb.includes(nombre) || nombre.includes(nombreDb);
      });
      if (match) return match.id;
    }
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

  /** Solo cierra la alerta en la app; no cambia la situación de la incidencia. */
  async cerrarAlerta(id: number, operadorRef?: string) {
    const { url, headers } = this.getPanicoBackendConfig();
    await axios.patch(`${url}/api/alerts/${id}/estado`, { estado: 'FINALIZADA', operadorRef }, { headers, timeout: 8000 });
  }

  olvidarLista() {
    this.cambios++;
  }

  /** Cambió el estado de una cuenta: también lo muestran sus casos */
  private cuentaCambiada() {
    this.cuentas++;
    this.olvidarLista();
  }

  /** Alerta de la app con los nombres que usa el frontend */
  formatoAlerta(
    a: AlertaRemota, incidenciaCecom: { id: number; codigoIncidencia: string } | null, jurisdiccion: { id: number; nombre: string } | null,
  ) {
    return {
      id:                a.id,
      nombreReportante:  `${a.user?.nombres ?? ''} ${a.user?.apellidos ?? ''}`.trim() || null,
      telefonoReportante: a.user?.telefono ?? null,
      dniReportante:     a.user?.dni ?? null,
      estadoReportante:  a.user?.estado ?? null,
      latitud:           a.lat ?? null,
      longitud:          a.lng ?? null,
      direccion:         a.direccionAprox ?? null,
      registradoEn:      a.createdAt ?? null,
      estadoApp:         a.estado ?? null,
      operadorRef:       a.operadorRef ?? null,
      motivoCierre:      a.motivoCierre ?? null,
      situacion:         null,
      jurisdiccion,
      incidenciaCecom,
    };
  }

  /** Devuelve nombre de jurisdicción a partir de coordenadas (sin lanzar error) */
  jurisdiccionNombre(lat: number, lng: number): { id: number; nombre: string } | null {
    if (!lat || !lng) return null;
    try {
      const id = this.detectarJurisdiccionId(lat, lng);
      const jur = this.jurisdiccionesDb.find((j) => j.id === id);
      return jur ? { id: jur.id, nombre: jur.nombre ?? '' } : null;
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
      FALSA:      ['falsa', 'descart', 'cancel'],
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
      this.cuentaCambiada();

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
      return d.includes('atendid') || d.includes('finaliz');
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
      this.cuentaCambiada();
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
    await this.gestionate.ponerAlDia(dni);
    const p = await this.prisma.personal.findFirst({
      where: { dni, estado: ESTADO_ACTIVO },
      select: { nombres: true, apellidos: true, celular: true, cargo: true, subgerencia: true, area: { select: { nombre: true } } },
    });
    return p
      ? { activo: true, nombres: p.nombres, apellidos: p.apellidos, telefono: p.celular, cargo: p.cargo, area: p.area?.nombre ?? p.subgerencia }
      : { activo: false };
  }

  async catalogoApp() {
    const tipos = await this.prisma.tipoCaso.findMany({
      where: { habilitado: true, subTipoCasos: { some: { habilitado: true } }, ...TIPOS_COMUNES },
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

  async listarUsuariosApp(params: ListarUsuariosAppDto) {
    const { url, headers } = this.getPanicoBackendConfig();
    try {
      const { data } = await axios.get(`${url}/api/users`, { headers, params, timeout: 8000 });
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
