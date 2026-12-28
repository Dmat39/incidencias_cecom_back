import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { mkdir, unlink } from 'fs/promises';
import { extname, isAbsolute, join } from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { PrismaService } from '../prisma/prisma.service';
import { OTRAS_AREAS, VECINOS } from '../auth/ambito';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { PanicoAppService, type Punto } from './panico-app.service';
import type { EstadoReporte, ValidarReporteDto } from './reportes-app.controller';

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
  codigoIncidencia?: string | null;
  operadorRef: string | null;
  createdAt: string;
  /** Solo personal: cuándo pasó, si no fue al enviarlo */
  ocurridoEn?: string | null;
  /** Llegó desde la app del trabajador municipal */
  esPersonal: boolean;
  /** Área del trabajador al reportar */
  area?: string | null;
  user: { id: number; nombres: string; apellidos: string; dni: string; telefono: string };
  archivos: { id: number; tipo: 'FOTO' | 'VIDEO' | 'AUDIO'; mime: string; tamano: number }[];
}

@Injectable()
export class ReportesAppService {
  private readonly logger = new Logger(ReportesAppService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: IncidenciasGateway,
    private readonly incidencias: IncidenciasService,
    private readonly panico: PanicoAppService,
  ) {}

  async avisarNuevo(reporteId: number, categoria: string, area?: string, punto?: Punto) {
    this.panico.avisados.add(`reporte-${reporteId}`);
    this.panico.olvidarLista();
    const [lugar, deArea] = await Promise.all([
      this.panico.lugarDe(`reportes/${reporteId}`, punto),
      area ? this.prisma.area.findFirst({ where: { nombre: area, habilitado: true }, select: { codigo: true } }) : null,
    ]);
    const origen = area ? deArea?.codigo ?? OTRAS_AREAS : VECINOS;
    this.gateway.emitNuevoReporteApp({ reporteId, categoria, area }, { categoria, origen, lugar });
    this.logger.log(`Webhook recibido: nuevo reporte #${reporteId} (${categoria})`);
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

  async cambiarEstado(id: number, estado: EstadoReporte, operadorRef?: string, codigoIncidencia?: string, motivo?: string) {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    try {
      const { data } = await axios.patch<ReporteRemoto>(
        `${url}/api/reportes/${id}/estado`, { estado, operadorRef, codigoIncidencia, motivo }, { headers, timeout: 8000 },
      );
      this.panico.olvidarLista();
      this.gateway.emitReporteAppActualizado({ reporteId: id, estado });
      return (await this.conIncidencia([data]))[0];
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }
  }

  async crearIncidencia(id: number, dto: ValidarReporteDto, usuario: { id: number; username: string; areaId: number }) {
    await this.incidencias.exigirSinIncidencia({ reporteAppId: id });

    const { url, headers } = this.panico.getPanicoBackendConfig();
    let reporte!: ReporteRemoto;
    try {
      reporte = (await axios.get<ReporteRemoto>(`${url}/api/reportes/${id}`, { headers, timeout: 8000 })).data;
    } catch (err) {
      this.panico.rethrowAxiosError(err);
    }

    const { user } = reporte;
    const personal = reporte.esPersonal
      ? await this.prisma.personal.findUnique({ where: { dni: user.dni }, select: { cargo: true, areaId: true } })
      : null;
    const derivada = await this.prisma.derivacion.findFirst({
      where: { clase: 'reporte', avisoId: id, medio: 'AREA' }, orderBy: { id: 'desc' }, select: { areaId: true },
    });
    // Si el validador no elige: a donde se derivó, el área del trabajador o la suya
    const areaId = dto.areaId ?? derivada?.areaId ?? personal?.areaId ?? usuario.areaId;
    const [area, subTipo, severidad, pendiente] = await Promise.all([
      this.prisma.area.findFirst({ where: { id: areaId, habilitado: true }, select: { nombre: true, usaTipos: true } }),
      dto.subTipoCasoId && dto.tipoCasoId ? this.prisma.subTipoCaso.findFirst({
        where: { id: dto.subTipoCasoId, tipoCasoId: dto.tipoCasoId, habilitado: true },
        select: { id: true, tipoCasoId: true, tipoCaso: { select: { unidadId: true } } },
      }) : null,
      this.prisma.severidad.findFirst({ where: { id: dto.severidadId }, select: { id: true } }),
      this.prisma.estadoIncidencia.findFirst({ where: { descripcion: { equals: 'PENDIENTE', mode: 'insensitive' } }, select: { id: true } }),
    ]);
    if (!area) throw new BadRequestException('El área no existe o está deshabilitada');
    if (area.usaTipos && !subTipo) throw new BadRequestException('El subtipo no corresponde al tipo elegido o está deshabilitado');
    if (!severidad) throw new BadRequestException('La severidad no existe');

    const evidencias = await this.descargarEvidencias(reporte);
    const { medioId, tipoReportanteId } = await this.origenDe(reporte);
    let incidencia: any;
    try {
      incidencia = await this.incidencias.registrar({
        reporteAppId: id,
        unidadId: area.usaTipos ? subTipo!.tipoCaso?.unidadId ?? Number(process.env.PANICO_UNIDAD_ID ?? 1) : undefined,
        tipoCasoId: area.usaTipos ? subTipo!.tipoCasoId : undefined,
        subTipoCasoId: area.usaTipos ? subTipo!.id : undefined,
        tipoReportanteId,
        nombreReportante: `${user.nombres} ${user.apellidos}`,
        telefonoReportante: user.telefono,
        direccion: reporte.direccionAprox ?? `GPS: ${reporte.lat}, ${reporte.lng}`,
        latitud: reporte.lat,
        longitud: reporte.lng,
        descripcion:
          `📱 REPORTE DE ${reporte.esPersonal ? `${(reporte.area ?? 'personal municipal').toUpperCase()} — App del trabajador` : 'VECINO — App Alerta SJL'}\n` +
          `${reporte.descripcion || '(sin descripción)'}\n\n` +
          `${/^por definir$/i.test(reporte.subtipo) ? '' : `Reportado como: ${reporte.subtipo}\n`}DNI: ${user.dni}\n${personal ? `Cargo: ${personal.cargo}\n` : ''}ID Reporte App: #${id}\n`,
        severidadId: dto.severidadId,
        situacionId: pendiente?.id,
        jurisdiccionId: this.panico.detectarJurisdiccionId(reporte.lat, reporte.lng),
        medioId,
        operadorId: Number(process.env.PANICO_OPERADOR_ID ?? 25),
        usuarioId: usuario.id,
        areaId,
        registradoEn: new Date(),
        ocurridoEn: new Date(reporte.ocurridoEn ?? reporte.createdAt),
        evidencias: {
          create: evidencias.guardadas.map((e) => ({ ...e, usuarioId: usuario.id, fechaHoraRegistro: new Date() })),
        },
      });
    } catch (e) {
      await Promise.all(evidencias.guardadas.map((x) => unlink(x.rutaArchivo).catch(() => {})));
      throw e;
    }

    this.gateway.emitNuevaIncidencia(incidencia);
    this.gateway.emitCasoAsignado(
      { incidenciaId: incidencia.id, codigo: incidencia.codigoIncidencia, area: area.nombre, por: usuario.username }, areaId,
    );
    this.logger.log(`Incidencia ${incidencia.codigoIncidencia} creada desde el reporte #${id}`);

    // La incidencia ya existe: si esto falla, la revisión periódica vuelve a avisar a la app
    const estado = reporte.estado === 'RECIBIDO' ? 'EN_ATENCION' : reporte.estado;
    await this.cambiarEstado(id, estado, usuario.username, incidencia.codigoIncidencia).catch((e) => {
      this.logger.warn(`Reporte #${id}: no se pudo avisar a la app del código: ${e.message}`);
      this.gateway.emitReporteAppActualizado({ reporteId: id, estado });
    });

    return {
      incidenciaId: incidencia.id as number,
      codigoIncidencia: incidencia.codigoIncidencia as string,
      evidenciasFallidas: evidencias.fallidas,
    };
  }

  /** El trabajador registra como "Incidencias de campo" (código R…); el vecino, como Botón de Pánico Digital. */
  private async origenDe(reporte: ReporteRemoto) {
    const vecino = {
      medioId: Number(process.env.PANICO_MEDIO_ID ?? 9),
      tipoReportanteId: Number(process.env.PANICO_TIPO_REPORTANTE_ID ?? 1),
    };
    if (!reporte.esPersonal) return vecino;
    const [medio, tipos] = await Promise.all([
      this.prisma.medioReporte.findFirst({ where: { codigo: 'R', habilitado: true }, select: { id: true } }),
      this.prisma.tipoReportante.findMany({ where: { habilitado: true }, select: { id: true, descripcion: true } }),
    ]);
    const tipo = (nombre: string) => tipos.find((t) => t.descripcion?.toUpperCase() === nombre.toUpperCase())?.id;
    return {
      medioId: medio?.id ?? vecino.medioId,
      tipoReportanteId: tipo(reporte.area ?? '') ?? tipo('PERSONAL MUNICIPAL') ?? vecino.tipoReportanteId,
    };
  }

  /** Incidencia de cada reporte que ya la tiene */
  async codigosDeReportes() {
    const filas = await this.prisma.incidencia.findMany({
      where: { reporteAppId: { not: null } },
      select: { id: true, codigoIncidencia: true, reporteAppId: true },
    });
    return new Map(filas.map((i) => [i.reporteAppId!, { id: i.id, codigoIncidencia: i.codigoIncidencia ?? '' }]));
  }

  /** Agrega la jurisdicción y la incidencia vinculada a cada reporte */
  private async conIncidencia(reportes: ReporteRemoto[]) {
    const porReporte = await this.codigosDeReportes();
    return reportes.map((r) => {
      return {
        ...r,
        jurisdiccion: this.panico.jurisdiccionNombre(r.lat, r.lng),
        incidenciaCecom: porReporte.get(r.id) ?? null,
      };
    });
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
