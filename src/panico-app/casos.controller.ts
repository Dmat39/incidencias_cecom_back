import { Body, Controller, Delete, Get, HttpCode, Param, ParseEnumPipe, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { UsuarioSesion } from '../auth/alcance';
import { RequiereAccion } from '../auth/decorators/accion.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { DerivacionesService } from './derivaciones.service';
import { DerivarDto } from './dto/derivar.dto';
import { SoltarTurnoDto, TomarTurnoDto } from './dto/turno.dto';
import { HistorialAppService, type Clase } from './historial-app.service';
import { TurnosService } from './turnos.service';

const CLASE = new ParseEnumPipe({ sos: 'sos', reporte: 'reporte' });

/** Un caso de Validación general, sea SOS o reporte: verlo y derivarlo. */
@ApiTags('Casos de la app')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('alertas')
@Controller('panico-app/casos/:clase/:id')
export class CasosController {
  constructor(
    private readonly historial: HistorialAppService,
    private readonly derivaciones: DerivacionesService,
    private readonly turnos: TurnosService,
  ) {}

  @Get()
  ver(@Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.historial.exigirVisible(clase, id, user);
  }

  /** Reserva el caso para quien lo abre: mientras lo tenga, nadie más puede cambiarlo */
  @Post('turno')
  @HttpCode(200)
  tomar(
    @Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number,
    @Body() dto: TomarTurnoDto, @CurrentUser() user: UsuarioSesion,
  ) {
    return this.turnos.tomar(clase, id, user, dto.socketId, dto.forzar);
  }

  @Delete('turno/:socketId')
  @HttpCode(200)
  async soltar(
    @Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number,
    @Param() { socketId }: SoltarTurnoDto, @CurrentUser() user: UsuarioSesion,
  ) {
    await this.turnos.soltar(clase, id, user, socketId);
    return { ok: true };
  }

  @Get('derivaciones')
  listar(@Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.derivaciones.listar(clase, id, user);
  }

  @Get('destinos')
  @RequiereAccion('derivar')
  destinos(@Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.derivaciones.destinos(clase, id, user);
  }

  @Post('derivar')
  @HttpCode(200)
  @RequiereAccion('derivar')
  derivar(
    @Param('clase', CLASE) clase: Clase, @Param('id', ParseIntPipe) id: number,
    @Body() dto: DerivarDto, @CurrentUser() user: UsuarioSesion,
  ) {
    return this.derivaciones.derivar(clase, id, dto, user);
  }
}
