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
import type { AccionAuditoria } from '../auditoria/auditoria.service';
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
  user: { id: number; nombres: string; apellidos: string; dni: string; telefono: string; estado?: string };
  archivos: { id: number; tipo: 'FOTO' | 'VIDEO' | 'AUDIO'; mime: string; tamano: number }[];
}

/** Vacía o solo coordenadas ("GPS: -12.0, -76.9"): en Registro general no dice dónde fue */
const sinDireccion = (d?: string | null) => !d?.trim() || /^(gps:?\s*)?-?\d+[.,]\d+\s*,/i.test(d.trim());

/** Generar el código es haber atendido el caso; lo que ya estaba cerrado no cambia */
export const conCodigo = (estado: EstadoReporte): EstadoReporte => (['RECIBIDO', 'EN_ATENCION'].includes(estado) ? 'ATENDIDO' : estado);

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
      return await this.conIncidencia(data);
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
    const direccion = (dto.direccion ?? reporte.direccionAprox)?.trim();
    if (sinDireccion(direccion)) {
      // La pantalla actual siempre manda la dirección: si no viene, quedó abierta desde antes de actualizar
      throw new BadRequestException(dto.direccion === undefined
        ? 'Esta pantalla quedó abierta de una versión anterior. Recarga la página (F5) y vuelve a generar el código'
        : 'Escribe la dirección: el reporte solo trae la ubicación del GPS');
    }
    const original = reporte.descripcion?.trim() ?? '';
    const texto = dto.descripcion?.trim() ?? original;
    if (original && !texto) throw new BadRequestException('La descripción no puede quedar vacía');
    const [area, unidadElegida, subTipo, severidad] = await Promise.all([
      this.prisma.area.findFirst({ where: { id: areaId, habilitado: true }, select: { codigo: true, nombre: true, usaTipos: true, unidadId: true } }),
      // Una unidad que es de otra área se registra derivando el caso a esa área
      dto.unidadId ? this.prisma.unidad.findFirst({
        where: { id: dto.unidadId, habilitado: true, areas: { none: { id: { not: areaId } } } }, select: { id: true },
      }) : null,
      dto.subTipoCasoId && dto.tipoCasoId ? this.prisma.subTipoCaso.findFirst({
        where: { id: dto.subTipoCasoId, tipoCasoId: dto.tipoCasoId, habilitado: true },
        select: { id: true, tipoCasoId: true },
      }) : null,
      this.prisma.severidad.findFirst({ where: { id: dto.severidadId }, select: { id: true } }),
    ]);
    if (!area) throw new BadRequestException('El área no existe o está deshabilitada');
    const unidadId = area.codigo === 'SERENAZGO' && dto.unidadId ? unidadElegida?.id : area.unidadId;
    if (!unidadId) throw new BadRequestException('La unidad no corresponde al área que la atiende');
    if (area.usaTipos && !subTipo) throw new BadRequestException('El subtipo no corresponde al tipo elegido o está deshabilitado');
    if (!severidad) throw new BadRequestException('La severidad no existe');

    const evidencias = await this.descargarEvidencias(reporte);
    const { medioId, tipoReportanteId } = await this.origenDe(reporte);
    let incidencia: any;
    try {
      incidencia = await this.incidencias.registrar({
        reporteAppId: id,
        unidadId,
        tipoCasoId: area.usaTipos ? subTipo!.tipoCasoId : undefined,
        subTipoCasoId: area.usaTipos ? subTipo!.id : undefined,
        tipoReportanteId,
        nombreReportante: `${user.nombres} ${user.apellidos}`,
        telefonoReportante: user.telefono,
        direccion,
        latitud: reporte.lat,
        longitud: reporte.lng,
        descripcion:
          `📱 REPORTE DE ${reporte.esPersonal ? `${(reporte.area ?? 'personal municipal').toUpperCase()} — App del trabajador` : 'VECINO — App Alerta SJL'}\n` +
          `${texto || '(sin descripción)'}\n\n` +
          `${/^por definir$/i.test(reporte.subtipo) ? '' : `Reportado como: ${reporte.subtipo}\n`}DNI: ${user.dni}\n${personal ? `Cargo: ${personal.cargo}\n` : ''}ID Reporte App: #${id}\n`,
        severidadId: dto.severidadId,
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
      }, texto === original ? undefined : {
        modulo: 'Validación general',
        accion: 'CORREGIR_TEXTO' satisfies AccionAuditoria,
        realizadoPorId: usuario.id,
        realizadoPor: usuario.username,
        detalles: {
          cambios: { descripcion: { antes: original, despues: texto } },
          reporte: `#${id}`, reportante: `${user.nombres} ${user.apellidos}`, dni: user.dni,
        },
      });
    } catch (e) {
      await Promise.all(evidencias.guardadas.map((x) => unlink(x.rutaArchivo).catch(() => {})));
      throw e;
    }

    this.panico.olvidarLista();
    this.gateway.emitNuevaIncidencia(incidencia);
    this.gateway.emitCasoAsignado(
      { incidenciaId: incidencia.id, codigo: incidencia.codigoIncidencia, area: area.nombre, por: usuario.username }, areaId,
    );
    this.logger.log(`Incidencia ${incidencia.codigoIncidencia} creada desde el reporte #${id}`);

    // La incidencia ya existe: si esto falla, la revisión periódica vuelve a avisar a la app
    const estado = conCodigo(reporte.estado);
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

  /** Agrega la jurisdicción y la incidencia vinculada al reporte */
  private async conIncidencia(r: ReporteRemoto) {
    const incidenciaCecom = await this.prisma.incidencia.findFirst({ where: { reporteAppId: r.id }, select: { id: true, codigoIncidencia: true } });
    return { ...r, jurisdiccion: this.panico.jurisdiccionNombre(r.lat, r.lng), incidenciaCecom };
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
