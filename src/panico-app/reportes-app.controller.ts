import {
  Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post,
  Query, Res, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { RequiereAccion } from '../auth/decorators/accion.decorator';
import type { UsuarioSesion } from '../auth/alcance';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { LlaveAppGuard } from './llave-app.guard';
import { ReportesAppService } from './reportes-app.service';
import { HistorialAppService } from './historial-app.service';
import { TurnosService } from './turnos.service';

export const ESTADOS_REPORTE = ['RECIBIDO', 'EN_ATENCION', 'ATENDIDO', 'CERRADO'] as const;
export type EstadoReporte = (typeof ESTADOS_REPORTE)[number];

/** Qué pasó con lo que llegó: sigue abierto, está en Registro general, se atendió sin código o se descartó. */
export const REGISTROS = ['por_validar', 'con_codigo', 'sin_codigo', 'descartado'] as const;
export type Registro = (typeof REGISTROS)[number];

/** Días en hora de Lima, AAAA-MM-DD */
export class PeriodoDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  desde?: string;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  hasta?: string;
}

export class DesdeDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Falta la fecha' })
  @IsISO8601({ strict: true }, { message: 'Esa fecha no existe' })
  desde: string;
}

export class HistorialAppDto extends PeriodoDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500)
  limit: number = 20;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fecha?: string;

  @IsOptional() @IsIn(['emergencia', 'incidente', 'otros'])
  categoria?: string;

  @IsOptional() @IsString()
  subtipo?: string;

  @IsOptional() @IsIn(REGISTROS)
  registro?: Registro;

  /** Vecinos, un área municipal u Otras áreas */
  @IsOptional() @IsString()
  origen?: string;

  /** Jurisdicción donde ocurrió */
  @IsOptional() @IsString()
  zona?: string;

  /** Solo los que llegaron derivados de otra área */
  @IsOptional() @IsIn(['1'])
  derivados?: string;
}

export class CambiarEstadoReporteDto {
  @IsIn(ESTADOS_REPORTE)
  estado: EstadoReporte;

  /** Obligatorio al cerrarlo sin incidencia */
  @IsOptional() @IsString() @MaxLength(300)
  motivo?: string;
}

/** Lo que decide el validador; lo que eligió el vecino queda en la descripción. */
export class ValidarReporteDto {
  /** Tipo y subtipo: obligatorios si el área de destino clasifica */
  @IsOptional() @IsInt()
  tipoCasoId?: number;

  @IsOptional() @IsInt()
  subTipoCasoId?: number;

  @IsInt() severidadId: number;

  /** Sin valor: el área a la que se derivó, la del trabajador que reporta o, si es vecino, la del validador */
  @IsOptional() @IsInt()
  areaId?: number;

  /** Solo Serenazgo elige (Policía, Bomberos); las demás áreas registran con la suya */
  @IsOptional() @IsInt()
  unidadId?: number;

  /** La que confirmó el validador; sin valor, la que envió la app */
  @IsOptional() @IsString() @MaxLength(300)
  direccion?: string;

  /** Texto corregido por el validador; el que envió la app no se modifica */
  @IsOptional() @IsString() @MaxLength(2000)
  descripcion?: string;
}

/** Reportes que llegan de la app de vecinos y de la app del trabajador municipal. */
@ApiTags('Reportes de la app')
@Controller('panico-app')
export class ReportesAppController {
  constructor(
    private readonly service: ReportesAppService,
    private readonly historial: HistorialAppService,
    private readonly turnos: TurnosService,
  ) {}

  /** Aviso de panico-backend al llegar un reporte. Se autentica con x-api-key, no con JWT. */
  @Post('webhook/nuevo-reporte')
  @HttpCode(200)
  @UseGuards(LlaveAppGuard)
  webhook(@Body() body: { reporteId: number; categoria: string; area?: string; lat?: number; lng?: number }) {
    void this.service.avisarNuevo(Number(body.reporteId), String(body.categoria), body.area ? String(body.area).slice(0, 80) : undefined, body);
    return { ok: true };
  }

  /** SOS y reportes en una sola lista, con el código de Registro general si lo tienen */
  @Get('historial')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  listarHistorial(@CurrentUser() user: UsuarioSesion, @Query() query: HistorialAppDto) {
    return this.historial.listar(query, user);
  }

  /** Capa del mapa en vivo: lo que se envió a las subgerencias */
  @Get('mapa/subgerencias')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  enSubgerencias(@CurrentUser() user: UsuarioSesion, @Query() { desde }: DesdeDto) {
    return this.historial.enSubgerencias(user, desde);
  }

  /** Quién tiene abierto cada caso ahora mismo */
  @Get('turnos')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  listarTurnos(@CurrentUser() user: UsuarioSesion) {
    return this.turnos.listar(user);
  }

  @Get('reportes/:id/archivos/:archivoId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async archivo(
    @Param('id', ParseIntPipe) id: number,
    @Param('archivoId', ParseIntPipe) archivoId: number,
    @CurrentUser() user: UsuarioSesion,
    @Res() res: Response,
  ) {
    await this.historial.exigirVisible('reporte', id, user);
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
  async cambiarEstado(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CambiarEstadoReporteDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.turnos.enTurno('reporte', id, user, async () => {
      const motivo = await this.historial.exigirCambio('reporte', id, dto.estado, dto.motivo, user);
      return this.service.cambiarEstado(id, dto.estado, user.username, undefined, motivo);
    });
  }

  /** Valida el reporte: genera el código, lo pasa a Registro general y copia sus evidencias. */
  @Post('reportes/:id/incidencia')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @RequiereAccion('validar')
  @ApiBearerAuth()
  async crearIncidencia(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ValidarReporteDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.turnos.enTurno('reporte', id, user, () => this.service.crearIncidencia(id, dto, user));
  }
}
