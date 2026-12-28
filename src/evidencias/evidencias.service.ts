import { Injectable, NotFoundException } from '@nestjs/common';
import { existsSync } from 'fs';
import { basename, resolve } from 'path';
import type { Alcance } from '../auth/alcance';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class EvidenciasService {
  constructor(private prisma: PrismaService) {}

  async create(incidenciaId: number, file: Express.Multer.File, usuarioId: number, alcance: Alcance) {
    const incidencia = await this.prisma.incidencia.findFirst({
      where: { id: incidenciaId, ...alcance },
    });
    if (!incidencia) throw new NotFoundException(`Incidencia #${incidenciaId} no encontrada`);

    return this.prisma.evidencia.create({
      data: {
        incidenciaId,
        usuarioId,
        nombreArchivo: file.originalname,
        rutaArchivo: file.path,
        fechaHoraRegistro: new Date(),
      },
    });
  }

  findByIncidencia(incidenciaId: number, alcance: Alcance) {
    return this.prisma.evidencia.findMany({
      where: { incidenciaId, incidencia: alcance },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Ruta en disco. Solo cuenta el nombre guardado: así no se puede salir de las carpetas de evidencias. */
  async archivo(id: number, alcance: Alcance) {
    const e = await this.prisma.evidencia.findFirst({ where: { id, incidencia: alcance } });
    const externa = process.env.EXTERNAL_FILES_PATH;
    const ruta = e?.rutaArchivo
      ? resolve(process.env.UPLOAD_DIR ?? 'uploads', basename(e.rutaArchivo.replace(/\\/g, '/')))
      : e?.nombreArchivo && externa ? resolve(externa, basename(e.nombreArchivo)) : null; // copiadas por srvi-backend
    if (!ruta || !existsSync(ruta)) throw new NotFoundException('Archivo no encontrado');
    return ruta;
  }

  async remove(id: number, alcance: Alcance) {
    const evidencia = await this.prisma.evidencia.findFirst({ where: { id, incidencia: alcance } });
    if (!evidencia) throw new NotFoundException(`Evidencia #${id} no encontrada`);
    return this.prisma.evidencia.delete({ where: { id } });
  }
}
