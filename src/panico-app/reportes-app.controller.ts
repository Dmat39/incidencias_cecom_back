import {
  Body, Controller, Get, Headers, HttpCode, Param, ParseIntPipe, Patch, Post,
  Query, Res, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ReportesAppService } from './reportes-app.service';

export const ESTADOS_REPORTE = ['RECIBIDO', 'EN_ATENCION', 'ATENDIDO', 'CERRADO'] as const;
export type EstadoReporte = (typeof ESTADOS_REPORTE)[number];

export class ListarReportesAppDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit: number = 20;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fecha?: string;

  @IsOptional() @IsIn(ESTADOS_REPORTE)
  estado?: EstadoReporte;

  @IsOptional() @IsIn(['emergencia', 'incidente', 'otros'])
  categoria?: string;

  @IsOptional() @IsString()
  subtipo?: string;
}

export class CambiarEstadoReporteDto {
  @IsIn(ESTADOS_REPORTE)
  estado: EstadoReporte;
}

/** Reportes que los vecinos envían desde la app (Emergencias, Urgencias y Otros reportes). */
@ApiTags('Reportes de la app')
@Controller('panico-app')
export class ReportesAppController {
  constructor(private readonly service: ReportesAppService) {}

  /** Aviso de panico-backend al llegar un reporte. Se autentica con x-api-key, no con JWT. */
  @Post('webhook/nuevo-reporte')
  @HttpCode(200)
  webhook(@Headers('x-api-key') apiKey: string, @Body() body: { reporteId: number; categoria: string }) {
    const expected = process.env.PANICO_API_KEY;
    if (!expected || apiKey !== expected) throw new UnauthorizedException('API key inválida');
    this.service.avisarNuevo(Number(body.reporteId), String(body.categoria));
    return { ok: true };
  }

  @Get('reportes')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  listar(@CurrentUser('id') usuarioId: number, @Query() query: ListarReportesAppDto) {
    return this.service.listar(query, usuarioId);
  }

  @Get('reportes/:id/archivos/:archivoId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async archivo(
    @Param('id', ParseIntPipe) id: number,
    @Param('archivoId', ParseIntPipe) archivoId: number,
    @Res() res: Response,
  ) {
    const { stream, mime, tamano } = await this.service.abrirArchivo(id, archivoId);
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' });
    if (tamano) res.set('Content-Length', tamano);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  @Patch('reportes/:id/estado')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  cambiarEstado(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CambiarEstadoReporteDto,
    @CurrentUser('username') username: string,
  ) {
    return this.service.cambiarEstado(id, dto.estado, username);
  }

  /** Registra la incidencia con el tipo y subtipo que eligió el vecino, y copia sus evidencias. */
  @Post('reportes/:id/incidencia')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  crearIncidencia(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: { id: number; username: string }) {
    return this.service.crearIncidencia(id, user);
  }
}
