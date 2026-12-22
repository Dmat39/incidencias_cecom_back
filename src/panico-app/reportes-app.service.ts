import { ConflictException, Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { mkdir, unlink } from 'fs/promises';
import { extname, isAbsolute, join } from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { PrismaService } from '../prisma/prisma.service';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { PanicoAppService } from './panico-app.service';
import type { EstadoReporte, ListarReportesAppDto } from './reportes-app.controller';

export interface ReporteRemoto {
  id: number;
  categoria: string;
  tipo: string;
  subtipo: string;
  descripcion: string;
  lat: number;
  lng: number;
  direccionAprox: string | null;
  estado: EstadoReporte;
  operadorRef: string | null;
  createdAt: string;
  user: { id: number; nombres: string; apellidos: string; dni: string; telefono: string };
  archivos: { id: number; tipo: 'FOTO' | 'VIDEO' | 'AUDIO'; mime: string; tamano: number }[];
}

export interface Conteo { categoria: string; subtipo: string; total: number }

const LIMITE_REMOTO = 1000;
const SEVERIDAD_POR_CATEGORIA: Record<string, string> = { emergencia: 'ALTA', incidente: 'MEDIA', otros: 'BAJA' };

/** Marca que enlaza la incidencia con su reporte. El salto final evita que #1 coincida con #12. */
const marca = (id: number) => `ID Reporte App: #${id}\n`;

/** Compara textos del catálogo sin importar tildes, signos, mayúsculas ni espacios dobles. */
const normalizar = (s?: string | null) =>
  (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

@Injectable()
export class ReportesAppService {
  private readonly logger = new Logger(ReportesAppService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: IncidenciasGateway,
    private readonly incidencias: IncidenciasService,
    private readonly panico: PanicoAppService,
  ) {}

  avisarNuevo(reporteId: number, categoria: string) {
    this.gateway.emitNuevoReporteApp({ reporteId, categoria });
    this.logger.log(`Webhook recibido: nuevo reporte #${reporteId} (${categoria})`);
  }

  async listar(q: ListarReportesAppDto, usuarioId: number) {
    const permitidas = await this.panico.jurisdiccionesEfectivas(usuarioId);
    const { fecha, estado, categoria, subtipo, page, limit } = q;

    if (!permitidas) {
      const r = await this.pedirLista({ page, limit, fecha, estado, categoria, subtipo });
      return { ...r, data: await this.conIncidencia(r.data) };
    }

    // La jurisdicción se calcula aquí a partir del GPS, así que se filtra y pagina de este lado
    const r = await this.pedirLista({ page: 1, limit: LIMITE_REMOTO, fecha, estado });
    const visibles = r.data.filter((x) => {
      const j = this.panico.jurisdiccionNombre(x.lat, x.lng);
      return j && permitidas.includes(j.id);
    });
    const conteos = new Map<string, Conteo>();
    for (const x of visibles) {
      const k = `${x.categoria}|${x.subtipo}`;
      const c = conteos.get(k) ?? { categoria: x.categoria, subtipo: x.subtipo, total: 0 };
      c.total++;
      conteos.set(k, c);
    }
    const filtrados = visibles.filter(
      (x) => (!categoria || x.categoria === categoria) && (!subtipo || x.subtipo === subtipo),
    );
    return {
      data: await this.conIncidencia(filtrados.slice((page - 1) * limit, page * limit)),
      total: filtrados.length,
      page,
      limit,
      totalPages: Math.ceil(filtrados.length / limit),
      conteos: [...conteos.values()],
    };
  }

  async abrirArchivo(reporteId: number, archivoId: number) {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    try {
      const r = await axios.get<Readable>(`${url}/api/reportes/${reporteId}/archivos/${archivoId}`, {
        headers, responseType: 'stream', timeout: 15000,
      });
      return {
        stream: r.data,
        mime: String(r.headers['content-type'] ?? 'application/octet-stream'),
        tamano: r.headers['content-length'] as string | undefined,
        nombre: /filename="([^"]+)"/.exec(String(r.headers['content-disposition']))?.[1] ?? '',
      };
    } catch (err: any) {
      // Con responseType stream el cuerpo del error no es JSON legible
      if (err?.response) err.response.data = 'No se pudo abrir el archivo del reporte';
      this.panico.rethrowAxiosError(err);
    }
  }

  async cambiarEstado(id: number, estado: EstadoReporte, operadorRef: string) {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch<ReporteRemoto>(
        `${url}/api/reportes/${id}/estado`, { estado, operadorRef }, { headers, timeout: 8000 },
      );
      this.gateway.emitReporteAppActualizado({ reporteId: id, estado });
      return (await this.conIncidencia([data]))[0];
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }
  }

  async crearIncidencia(id: number, usuario: { id: number; username: string }) {
    const yaExiste = await this.prisma.incidencia.findFirst({
      where: { descripcion: { contains: marca(id) } },
      select: { codigoIncidencia: true },
    });
    if (yaExiste) {
      throw new ConflictException(`El reporte #${id} ya tiene la incidencia ${yaExiste.codigoIncidencia}`);
    }

    const { url, headers } = this.panico.getPanicoBackendConfig();
    let reporte!: ReporteRemoto;
    try {
      reporte = (await axios.get<ReporteRemoto>(`${url}/api/reportes/${id}`, { headers, timeout: 8000 })).data;
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }

    const [{ tipoCasoId, subTipoCasoId, unidadId }, severidad] = await Promise.all([
      this.buscarTipificacion(reporte.tipo, reporte.subtipo),
      this.prisma.severidad.findFirst({
        where: { descripcion: { equals: SEVERIDAD_POR_CATEGORIA[reporte.categoria], mode: 'insensitive' } },
      }),
    ]);

    const evidencias = await this.descargarEvidencias(reporte);
    const medioId = Number(process.env.PANICO_MEDIO_ID ?? 9);
    const { user } = reporte;
    let incidencia: any;
    try {
      incidencia = await this.prisma.incidencia.create({
        data: {
          codigoIncidencia: await this.incidencias.generarCodigo(medioId),
          unidadId: unidadId ?? Number(process.env.PANICO_UNIDAD_ID ?? 1),
          tipoCasoId,
          subTipoCasoId,
          tipoReportanteId: Number(process.env.PANICO_TIPO_REPORTANTE_ID ?? 1),
          nombreReportante: `${user.nombres} ${user.apellidos}`,
          telefonoReportante: user.telefono,
          direccion: reporte.direccionAprox ?? `GPS: ${reporte.lat}, ${reporte.lng}`,
          latitud: reporte.lat,
          longitud: reporte.lng,
          descripcion:
            `📱 REPORTE DE VECINO — App Alerta SJL\n${reporte.descripcion}\n\n` +
            `Reportado como: ${reporte.subtipo}\nDNI: ${user.dni}\n${marca(id)}`,
          severidadId: severidad?.id,
          jurisdiccionId: this.panico.detectarJurisdiccionId(reporte.lat, reporte.lng),
          medioId,
          operadorId: Number(process.env.PANICO_OPERADOR_ID ?? 25),
          usuarioId: usuario.id,
          registradoEn: new Date(),
          ocurridoEn: new Date(reporte.createdAt),
          evidencias: {
            create: evidencias.guardadas.map((e) => ({ ...e, usuarioId: usuario.id, fechaHoraRegistro: new Date() })),
          },
        },
        include: {
          unidad: true, tipoCaso: true, subTipoCaso: true, tipoReportante: true, severidad: true,
          jurisdiccion: true, situacion: true, medio: true, operador: true,
        },
      });
    } catch (e) {
      await Promise.all(evidencias.guardadas.map((x) => unlink(x.rutaArchivo).catch(() => {})));
      throw e;
    }

    this.gateway.emitNuevaIncidencia(incidencia);
    this.logger.log(`Incidencia ${incidencia.codigoIncidencia} creada desde el reporte #${id}`);

    if (reporte.estado === 'RECIBIDO') {
      // La incidencia ya existe: si esto falla, el operador puede cambiar el estado a mano
      await this.cambiarEstado(id, 'EN_ATENCION', usuario.username).catch((e) =>
        this.logger.warn(`Reporte #${id}: no se pudo pasar a EN_ATENCION: ${e.message}`),
      );
    }

    return {
      incidenciaId: incidencia.id as number,
      codigoIncidencia: incidencia.codigoIncidencia as string,
      evidenciasFallidas: evidencias.fallidas,
    };
  }

  private async pedirLista(params: Record<string, unknown>) {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    try {
      const { data } = await axios.get<{
        data: ReporteRemoto[]; total: number; page: number; limit: number; totalPages: number; conteos: Conteo[];
      }>(`${url}/api/reportes`, { headers, params, timeout: 8000 });
      return data;
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }
  }

  /** Agrega la jurisdicción y la incidencia vinculada a cada reporte */
  private async conIncidencia(reportes: ReporteRemoto[]) {
    const incidencias = reportes.length
      ? await this.prisma.incidencia.findMany({
          where: { OR: reportes.map((r) => ({ descripcion: { contains: marca(r.id) } })) },
          select: { id: true, codigoIncidencia: true, descripcion: true },
        })
      : [];
    return reportes.map((r) => {
      const inc = incidencias.find((i) => i.descripcion?.includes(marca(r.id)));
      return {
        ...r,
        jurisdiccion: this.panico.jurisdiccionNombre(r.lat, r.lng),
        incidenciaCecom: inc ? { id: inc.id, codigoIncidencia: inc.codigoIncidencia } : null,
      };
    });
  }

  /** Si el subtipo no está en el catálogo se usa "OTROS" del mismo tipo, y el texto original queda en la descripción. */
  private async buscarTipificacion(tipo: string, subtipo: string) {
    const tipos = await this.prisma.tipoCaso.findMany({ where: { habilitado: true }, include: { subTipoCasos: true } });
    const t = tipos.find((x) => normalizar(x.descripcion) === normalizar(tipo));
    const subs = (t?.subTipoCasos ?? []).filter((s) => s.habilitado);
    const s =
      subs.find((x) => normalizar(x.descripcion) === normalizar(subtipo)) ??
      subs.find((x) => normalizar(x.descripcion) === 'OTROS');
    if (!t || normalizar(s?.descripcion) !== normalizar(subtipo)) {
      this.logger.warn(`Sin coincidencia exacta en el catálogo: "${tipo}" / "${subtipo}"`);
    }
    return { tipoCasoId: t?.id, subTipoCasoId: s?.id, unidadId: t?.unidadId };
  }

  private async descargarEvidencias(reporte: ReporteRemoto) {
    const dir = process.env.UPLOAD_DIR ?? 'uploads';
    const carpeta = isAbsolute(dir) ? dir : join(process.cwd(), dir);
    const guardadas: { nombreArchivo: string; rutaArchivo: string }[] = [];
    let fallidas = 0;
    if (reporte.archivos.length) await mkdir(carpeta, { recursive: true });
    for (const a of reporte.archivos) {
      const ruta = { actual: '' };
      try {
        const { stream, nombre } = await this.abrirArchivo(reporte.id, a.id);
        const ext = extname(nombre);
        ruta.actual = join(carpeta, `${randomUUID()}${ext}`);
        await pipeline(stream, createWriteStream(ruta.actual));
        guardadas.push({
          nombreArchivo: `reporte-${reporte.id}-${a.tipo.toLowerCase()}-${a.id}${ext}`,
          rutaArchivo: ruta.actual,
        });
      } catch (e: any) {
        fallidas++;
        if (ruta.actual) await unlink(ruta.actual).catch(() => {});
        this.logger.warn(`Evidencia ${a.id} del reporte #${reporte.id} no se copió: ${e.message}`);
      }
    }
    return { guardadas, fallidas };
  }
}
