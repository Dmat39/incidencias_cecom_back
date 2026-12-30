import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as ExcelJS from 'exceljs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { bbox, booleanPointInPolygon, point, polygon } from '@turf/turf';
import { Prisma } from '@prisma/client';
import type { Alcance } from '../auth/alcance';
import { enLima } from '../common/lima';
import { PrismaService } from '../prisma/prisma.service';

/** Filas que se tienen en memoria a la vez, sin importar cuántas lleve el reporte */
const POR_LOTE = 1000;

const nombres = (cuantos: number, formato: Intl.DateTimeFormatOptions, fecha: (i: number) => number) => {
  const f = new Intl.DateTimeFormat('es-PE', { timeZone: 'UTC', ...formato });
  return Array.from({ length: cuantos }, (_, i) => capitalizar(f.format(fecha(i))));
};
const MESES = nombres(12, { month: 'long' }, (i) => Date.UTC(2024, i, 1));
const DIAS = nombres(7, { weekday: 'long' }, (i) => Date.UTC(2024, 8, 1 + i)); // el 1/9/2024 fue domingo

function capitalizar(txt: string): string {
  return txt ? txt.charAt(0).toUpperCase() + txt.slice(1) : '';
}

/**
 * Desglosa la fecha en columnas separadas para que se pueda filtrar por cada
 * parte desde el autofiltro de Excel, sin tener que manipular la celda.
 * Todo se calcula en hora de Lima, igual que el resto del reporte.
 */
function columnasFecha(date: Date | null) {
  if (!date) return { fechaRegistro: '', anio: '', mes: '', dia: '', diaSemana: '', hora: '', turno: '' };
  const fechaRegistro = enLima(date);
  const [anio, mes, dia] = fechaRegistro.slice(0, 10).split('-').map(Number);
  const hora = fechaRegistro.slice(11);
  const h = Number(hora.slice(0, 2));
  return {
    fechaRegistro, anio, mes: MESES[mes - 1], dia, diaSemana: DIAS[new Date(Date.UTC(anio, mes - 1, dia)).getUTCDay()], hora,
    turno: h >= 6 && h < 14 ? 'Mañana' : h >= 14 && h < 22 ? 'Tarde' : 'Noche',
  };
}

type Columna = Partial<ExcelJS.Column> & { key: string };

const encabezado = (sheet: ExcelJS.Worksheet) => sheet.getRow(1).eachCell((cell) => {
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
  cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
  cell.alignment = { horizontal: 'center' };
});

function siNo(v: boolean | null | undefined): string {
  if (v == null) return 'No registra';
  return v ? 'Sí' : 'No';
}

const TIPO_MOTOS_LABEL: Record<string, string> = {
  ANTIGUAS: 'Antiguas',
  NUEVAS:   'Nuevas (donadas por Lima)',
  AMBAS:    'Antiguas y nuevas',
};

/** Columnas de apoyo recibido, comunes a todas las hojas de detalle. */
function columnasApoyo(inc: { apoyoConvenio: boolean | null; participacionMotorizados: boolean | null; tipoMotos: string | null }) {
  return {
    apoyoConvenio: siNo(inc.apoyoConvenio),
    motorizados:   siNo(inc.participacionMotorizados),
    tipoMotos:     inc.tipoMotos ? TIPO_MOTOS_LABEL[inc.tipoMotos] ?? inc.tipoMotos : '',
  };
}

const SELECT_DETALLE = {
  id: true, codigoIncidencia: true, registradoEn: true, descripcion: true, direccion: true, latitud: true, longitud: true,
  apoyoConvenio: true, participacionMotorizados: true, tipoMotos: true, nombreReportante: true, telefonoReportante: true,
  unidadId: true, tipoCasoId: true, subTipoCasoId: true, jurisdiccionId: true, situacionId: true, severidadId: true,
  medioId: true, operadorId: true, usuarioId: true,
} satisfies Prisma.IncidenciaSelect;

const COLUMNAS_ZONA: Columna[] = [
  { header: 'Código',         key: 'codigo',        width: 15 },
  { header: 'Fecha Registro', key: 'fechaRegistro', width: 20 },
  { header: 'Año',            key: 'anio',          width: 8  },
  { header: 'Mes',            key: 'mes',           width: 12 },
  { header: 'Día',            key: 'dia',           width: 6  },
  { header: 'Día Semana',     key: 'diaSemana',     width: 12 },
  { header: 'Hora',           key: 'hora',          width: 10 },
  { header: 'Turno',          key: 'turno',         width: 12 },
  { header: 'Unidad',         key: 'unidad',        width: 15 },
  { header: 'Tipo Caso',      key: 'tipoCaso',      width: 20 },
  { header: 'Subtipo',        key: 'subTipoCaso',   width: 20 },
  { header: 'Descripción',    key: 'descripcion',   width: 40 },
  { header: 'Apoyo Convenio', key: 'apoyoConvenio', width: 15 },
  { header: 'Motorizados',    key: 'motorizados',   width: 13 },
  { header: 'Tipo de Motos',  key: 'tipoMotos',     width: 24 },
  { header: 'Dirección',      key: 'direccion',     width: 30 },
  { header: 'Coordenadas',    key: 'coordenadas',   width: 28 },
  { header: 'Jurisdicción',   key: 'jurisdiccion',  width: 15 },
  { header: 'Estado',         key: 'estado',        width: 15 },
  { header: 'Severidad',      key: 'severidad',     width: 12 },
  { header: 'Medio',          key: 'medio',         width: 12 },
  { header: 'Reportante',     key: 'reportante',    width: 20 },
  { header: 'Teléfono',       key: 'telefono',      width: 15 },
  { header: 'Operador',       key: 'operador',      width: 15 },
  { header: 'Usuario',        key: 'usuario',       width: 15 },
];

type Catalogos = Awaited<ReturnType<ReportesService['catalogos']>>;

@Injectable()
export class ReportesService {
  constructor(private prisma: PrismaService) {}

  /** Nombres de cada catálogo por id: son pocos y se repiten en todas las filas */
  private async catalogos() {
    const select = { id: true, descripcion: true } as const;
    const [unidad, tipo, subtipo, severidad, situacion, medio, operador, jurisdiccion, usuario] = await Promise.all([
      this.prisma.unidad.findMany({ select }),
      this.prisma.tipoCaso.findMany({ select }),
      this.prisma.subTipoCaso.findMany({ select }),
      this.prisma.severidad.findMany({ select }),
      this.prisma.estadoIncidencia.findMany({ select }),
      this.prisma.medioReporte.findMany({ select }),
      this.prisma.operador.findMany({ select }),
      this.prisma.jurisdiccion.findMany({ select: { id: true, nombre: true } }),
      this.prisma.usuario.findMany({ select: { id: true, nombres: true, apellidos: true } }),
    ]);
    const por = (filas: { id: number; descripcion: string | null }[]) => new Map(filas.map((f) => [f.id, f.descripcion]));
    return {
      unidad: por(unidad), tipo: por(tipo), subtipo: por(subtipo), severidad: por(severidad), situacion: por(situacion),
      medio: por(medio), operador: por(operador),
      jurisdiccion: new Map(jurisdiccion.map((j) => [j.id, j.nombre])),
      usuario: new Map(usuario.map((u) => [u.id, [u.nombres, u.apellidos].filter(Boolean).join(' ')])),
    };
  }

  private buildWhereFechas(fechaInicio?: string, fechaFin?: string): object {
    const where: any = {};
    if (fechaInicio || fechaFin) {
      where.registradoEn = {};
      if (fechaInicio) where.registradoEn.gte = new Date(fechaInicio + 'T05:00:00.000Z');
      if (fechaFin) {
        const hasta = new Date(fechaFin + 'T05:00:00.000Z');
        hasta.setDate(hasta.getDate() + 1);
        where.registradoEn.lte = new Date(hasta.getTime() - 1);
      }
    }
    return where;
  }

  /**
   * El libro se escribe en un archivo temporal mientras se arma, no en memoria: exportar un año
   * no debe dejar sin RAM al servidor ni detener las alarmas. Quien lo pide borra el archivo.
   */
  private async escribir(armar: (libro: ExcelJS.stream.xlsx.WorkbookWriter) => Promise<void>): Promise<string> {
    const ruta = join(tmpdir(), `cecom-${randomUUID()}.xlsx`);
    const libro = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: ruta, useStyles: true, zip: { zlib: { level: 6 } } });
    try {
      await armar(libro);
      await libro.commit();
      return ruta;
    } catch (e) {
      await unlink(ruta).catch(() => {});
      throw e;
    }
  }

  /** Hoja con una fila por incidencia, filtros en cada encabezado y la cabecera fija. */
  private async hojaDetalle(
    libro: ExcelJS.stream.xlsx.WorkbookWriter, nombre: string, columnas: Columna[], ids: number[], nombresDe: Catalogos, sinTelefono: string,
  ) {
    const hoja = libro.addWorksheet(nombre, { views: [{ state: 'frozen', ySplit: 1 }] });
    hoja.columns = columnas;
    encabezado(hoja);
    if (ids.length) hoja.autoFilter = { from: { row: 1, column: 1 }, to: { row: ids.length + 1, column: columnas.length } };

    for (let i = 0; i < ids.length; i += POR_LOTE) {
      const lote = ids.slice(i, i + POR_LOTE);
      const filas = new Map((await this.prisma.incidencia.findMany({ where: { id: { in: lote } }, select: SELECT_DETALLE })).map((f) => [f.id, f]));
      for (const id of lote) {
        const inc = filas.get(id);
        if (!inc) continue; // la eliminaron mientras se exportaba
        hoja.addRow({
          codigo:       inc.codigoIncidencia ?? '',
          ...columnasFecha(inc.registradoEn),
          unidad:       nombresDe.unidad.get(inc.unidadId!) ?? '',
          tipoCaso:     nombresDe.tipo.get(inc.tipoCasoId!) ?? '',
          subTipoCaso:  nombresDe.subtipo.get(inc.subTipoCasoId!) ?? '',
          descripcion:  inc.descripcion ?? '',
          ...columnasApoyo(inc),
          direccion:    inc.direccion ?? '',
          coordenadas:  inc.latitud != null && inc.longitud != null ? `${Number(inc.latitud)}, ${Number(inc.longitud)}` : '',
          jurisdiccion: nombresDe.jurisdiccion.get(inc.jurisdiccionId!) ?? '',
          estado:       nombresDe.situacion.get(inc.situacionId!) ?? '',
          severidad:    nombresDe.severidad.get(inc.severidadId!) ?? '',
          medio:        nombresDe.medio.get(inc.medioId!) ?? '',
          reportante:   inc.nombreReportante   || 'No registra',
          telefono:     inc.telefonoReportante || sinTelefono,
          operador:     nombresDe.operador.get(inc.operadorId!) ?? '',
          usuario:      nombresDe.usuario.get(inc.usuarioId!) ?? '',
        }).commit();
      }
    }
    hoja.commit();
  }

  async generarExcelCompleto(filters: {
    fechaInicio?: string;
    fechaFin?: string;
    unidadId?: number;
    situacionId?: number;
    tipoCasoIds?: number[];
    subTipoCasoIds?: number[];
    jurisdiccionId?: number;
  }, alcance: Alcance): Promise<string> {
    const where: any = { ...alcance, ...this.buildWhereFechas(filters.fechaInicio, filters.fechaFin) };
    if (filters.unidadId)                 where.unidadId       = filters.unidadId;
    if (filters.situacionId)              where.situacionId    = filters.situacionId;
    if (filters.tipoCasoIds?.length)      where.tipoCasoId     = { in: filters.tipoCasoIds };
    if (filters.subTipoCasoIds?.length)   where.subTipoCasoId  = { in: filters.subTipoCasoIds };
    if (filters.jurisdiccionId)           where.jurisdiccionId = filters.jurisdiccionId;

    const [byTipo, bySubtipo, byJurisdiccion, ids, nombresDe] = await Promise.all([
      this.prisma.incidencia.groupBy({ by: ['tipoCasoId'],                 where, _count: { id: true }, orderBy: { _count: { id: 'desc' } } }),
      this.prisma.incidencia.groupBy({ by: ['tipoCasoId', 'subTipoCasoId'], where, _count: { id: true }, orderBy: { _count: { id: 'desc' } } }),
      this.prisma.incidencia.groupBy({ by: ['jurisdiccionId'],              where, _count: { id: true }, orderBy: { _count: { id: 'desc' } } }),
      this.prisma.incidencia.findMany({ where, select: { id: true }, orderBy: [{ registradoEn: 'asc' }, { id: 'asc' }] }),
      this.catalogos(),
    ]);

    return this.escribir(async (workbook) => {
      // ── Hoja 1: Totales por Tipo de Caso ──────────────────────────────────────
      const sh1 = workbook.addWorksheet('Por Tipo de Caso');
      sh1.columns = [
        { header: 'Tipo de Caso', key: 'tipo',     width: 30 },
        { header: 'Cantidad',     key: 'cantidad', width: 14 },
      ];
      encabezado(sh1);
      byTipo.forEach((row) =>
        sh1.addRow({ tipo: nombresDe.tipo.get(row.tipoCasoId ?? 0) ?? 'Sin tipo', cantidad: row._count.id }),
      );
      const t1 = sh1.addRow({ tipo: 'TOTAL', cantidad: byTipo.reduce((s, r) => s + r._count.id, 0) });
      t1.font = { bold: true };
      sh1.commit();

      // ── Hoja 2: Totales por Subtipo de Caso ───────────────────────────────────
      const sh2 = workbook.addWorksheet('Por Subtipo de Caso');
      sh2.columns = [
        { header: 'Tipo de Caso',    key: 'tipo',     width: 28 },
        { header: 'Subtipo de Caso', key: 'subtipo',  width: 30 },
        { header: 'Cantidad',        key: 'cantidad', width: 14 },
      ];
      encabezado(sh2);
      bySubtipo.forEach((row) =>
        sh2.addRow({
          tipo:     nombresDe.tipo.get(row.tipoCasoId ?? 0)       ?? 'Sin tipo',
          subtipo:  nombresDe.subtipo.get(row.subTipoCasoId ?? 0) ?? 'Sin subtipo',
          cantidad: row._count.id,
        }),
      );
      const t2 = sh2.addRow({ tipo: 'TOTAL', subtipo: '', cantidad: bySubtipo.reduce((s, r) => s + r._count.id, 0) });
      t2.font = { bold: true };
      sh2.commit();

      // ── Hoja 3: Totales por Jurisdicción / Zona ───────────────────────────────
      const sh3 = workbook.addWorksheet('Por Zona');
      sh3.columns = [
        { header: 'Zona / Jurisdicción', key: 'zona',     width: 30 },
        { header: 'Cantidad',            key: 'cantidad', width: 14 },
      ];
      encabezado(sh3);
      byJurisdiccion.forEach((row) =>
        sh3.addRow({
          zona:     row.jurisdiccionId ? nombresDe.jurisdiccion.get(row.jurisdiccionId) ?? 'Sin nombre' : 'Sin zona',
          cantidad: row._count.id,
        }),
      );
      const t3 = sh3.addRow({ zona: 'TOTAL', cantidad: byJurisdiccion.reduce((s, r) => s + r._count.id, 0) });
      t3.font = { bold: true };
      sh3.commit();

      // ── Hoja 4: Detalle de Incidencias ────────────────────────────────────────
      await this.hojaDetalle(workbook, 'Detalle Incidencias', [
        { header: 'Código',         key: 'codigo',        width: 15 },
        { header: 'Fecha Registro', key: 'fechaRegistro', width: 20 },
        { header: 'Año',            key: 'anio',          width: 8  },
        { header: 'Mes',            key: 'mes',           width: 12 },
        { header: 'Día',            key: 'dia',           width: 6  },
        { header: 'Día Semana',     key: 'diaSemana',     width: 12 },
        { header: 'Hora',           key: 'hora',          width: 10 },
        { header: 'Turno',          key: 'turno',         width: 12 },
        { header: 'Unidad',         key: 'unidad',        width: 15 },
        { header: 'Tipo Caso',      key: 'tipoCaso',      width: 20 },
        { header: 'Subtipo',        key: 'subTipoCaso',   width: 22 },
        { header: 'Descripción',    key: 'descripcion',   width: 40 },
        { header: 'Apoyo Convenio', key: 'apoyoConvenio', width: 15 },
        { header: 'Motorizados',    key: 'motorizados',   width: 13 },
        { header: 'Tipo de Motos',  key: 'tipoMotos',     width: 24 },
        { header: 'Dirección',      key: 'direccion',     width: 30 },
        { header: 'Zona',           key: 'jurisdiccion',  width: 15 },
        { header: 'Estado',         key: 'estado',        width: 15 },
        { header: 'Severidad',      key: 'severidad',     width: 12 },
        { header: 'Medio',          key: 'medio',         width: 12 },
        { header: 'Reportante',     key: 'reportante',    width: 20 },
        { header: 'Teléfono',       key: 'telefono',      width: 15 },
        { header: 'Operador',       key: 'operador',      width: 15 },
        { header: 'Usuario',        key: 'usuario',       width: 18 },
      ], ids.map((i) => i.id), nombresDe, 'No registra');
    });
  }

  async generarExcelZona(dto: {
    fechaInicio?: string;
    fechaFin?: string;
    polygon: [number, number][];
  }, alcance: Alcance): Promise<string> {
    const { polygon: coords } = dto;
    const [primero, ultimo] = [coords[0], coords[coords.length - 1]];
    const cerrado = primero[0] === ultimo[0] && primero[1] === ultimo[1];
    const zona = polygon([cerrado ? coords : [...coords, primero]]);
    const [oeste, sur, este, norte] = bbox(zona);

    // La base descarta lo que está lejos; el borde exacto se revisa aquí
    const cercanas = await this.prisma.incidencia.findMany({
      where: {
        ...alcance, ...this.buildWhereFechas(dto.fechaInicio, dto.fechaFin),
        latitud: { gte: sur, lte: norte }, longitud: { gte: oeste, lte: este },
      },
      select: { id: true, latitud: true, longitud: true },
      orderBy: [{ registradoEn: 'asc' }, { id: 'asc' }],
    });
    const ids = cercanas.filter((i) => booleanPointInPolygon(point([Number(i.longitud), Number(i.latitud)]), zona)).map((i) => i.id);
    const nombresDe = await this.catalogos();
    return this.escribir((libro) => this.hojaDetalle(libro, 'Incidencias', COLUMNAS_ZONA, ids, nombresDe, 'No registra teléfono'));
  }
}
