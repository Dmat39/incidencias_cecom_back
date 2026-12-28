import { Body, Controller, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { alcanceDe, type UsuarioSesion } from '../auth/alcance';
import { ReportesService } from './reportes.service';

@ApiTags('Reportes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('reportes', 'incidencias')
@Controller('reportes')
export class ReportesController {
  constructor(private reportesService: ReportesService) {}

  @Post('excel-completo')
  @ApiOperation({ summary: 'Reporte completo: totales por tipo, subtipo, zona y detalle de incidencias' })
  async generarExcelCompleto(
    @Body()
    filters: {
      fechaInicio?: string;
      fechaFin?: string;
      unidadId?: number;
      situacionId?: number;
      tipoCasoIds?: number[];
      subTipoCasoIds?: number[];
      jurisdiccionId?: number;
    },
    @CurrentUser() user: UsuarioSesion,
    @Res() res: Response,
  ) {
    const buffer = await this.reportesService.generarExcelCompleto(filters, alcanceDe(user));
    const fecha = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Lima' });
    const filename = `reporte_completo_${fecha}.xlsx`;
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Post('excel-zona')
  @Roles('admin')
  @ApiOperation({ summary: 'Generar reporte Excel filtrado por perímetro geográfico' })
  async generarExcelZona(
    @Body()
    dto: {
      fechaInicio?: string;
      fechaFin?: string;
      polygon: [number, number][];
    },
    @CurrentUser() user: UsuarioSesion,
    @Res() res: Response,
  ) {
    const buffer = await this.reportesService.generarExcelZona(dto, alcanceDe(user));
    const fecha = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Lima' });
    const filename = `reporte_zona_${fecha}.xlsx`;
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }
}
