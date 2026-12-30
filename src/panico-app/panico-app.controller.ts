import { Controller, Post, Get, Patch, Body, Param, HttpCode, UseGuards, ParseIntPipe, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import type { UsuarioSesion } from '../auth/alcance';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CreateIncidenciaDto } from '../incidencias/dto/create-incidencia.dto';
import { RequiereAccion } from '../auth/decorators/accion.decorator';
import { HistorialAppService } from './historial-app.service';
import { TurnosService } from './turnos.service';
import { ListarUsuariosAppDto } from './dto/listar-usuarios-app.dto';
import { LlaveAppGuard } from './llave-app.guard';
import { PanicoAppService } from './panico-app.service';
import { PeriodoDto } from './reportes-app.controller';

@Controller('panico-app')
export class PanicoAppController {
  constructor(
    private readonly service: PanicoAppService,
    private readonly historial: HistorialAppService,
    private readonly turnos: TurnosService,
  ) {}

  /**
   * Webhook llamado por panico-backend cuando se crea una nueva alerta.
   * No requiere JWT — autenticado con x-api-key (PANICO_API_KEY).
   */
  @Post('webhook/nueva-alerta')
  @UseGuards(LlaveAppGuard)
  @HttpCode(200)
  webhookNuevaAlerta(
    @Body() body: { alertaId: number; lat?: number; lng?: number },
  ) {
    // Sin esperar: la app no debe quedar pendiente de la ubicación
    void this.service.procesarWebhookNuevaAlerta(Number(body.alertaId), body);
    return { ok: true };
  }

  /**
   * La app pregunta si alguien sigue siendo personal activo.
   * Autenticado con x-api-key; sin llave configurada no responde, porque son datos de personal.
   */
  @Get('webhook/personal/:dni')
  @UseGuards(LlaveAppGuard)
  personalActivo(@Param('dni') dni: string) {
    return this.service.personalActivo(dni);
  }

  /** Tipos y subtipos vigentes, para que el personal clasifique desde la app */
  @Get('webhook/catalogo')
  @UseGuards(LlaveAppGuard)
  catalogo() {
    return this.service.catalogoApp();
  }

  /** Cuentas de la app del trabajador: quién está conectado, desde qué celular y códigos sin usar */
  @Get('personal')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  listarPersonal(@CurrentUser() user: UsuarioSesion) {
    return this.service.listarPersonal(user);
  }

  @Get('personal/:dni/movimientos')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  movimientosPersonal(@Param('dni') dni: string, @CurrentUser() user: UsuarioSesion) {
    return this.service.movimientosPersonal(dni, user);
  }

  @Patch('personal/:dni/cerrar-sesion')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  cerrarSesionPersonal(@Param('dni') dni: string, @CurrentUser() user: UsuarioSesion) {
    return this.service.cambiarAccesoPersonal(dni, 'cerrar-sesion', user);
  }

  @Patch('personal/:dni/quitar-acceso')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  quitarAccesoPersonal(@Param('dni') dni: string, @CurrentUser() user: UsuarioSesion, @Body('motivo') motivo?: string) {
    return this.service.cambiarAccesoPersonal(dni, 'quitar-acceso', user, motivo);
  }

  /** Código de un solo uso: crea la cuenta del trabajador, o la pasa a otro celular con otra contraseña */
  @Post('personal/:dni/codigo')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  async generarCodigoPersonal(@Param('dni') dni: string, @CurrentUser() user: UsuarioSesion) {
    return this.service.generarCodigoPersonal(dni, user);
  }

  /** Registra la incidencia de una alerta SOS: guarda, genera el código y cierra la alerta */
  @Post('alertas/:id/incidencia')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  @RequiereAccion('validar')
  async crearIncidencia(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateIncidenciaDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.turnos.enTurno('sos', id, user, () => this.service.registrarIncidencia(id, dto, user));
  }

  /** Lo que llegó a Validación general en el periodo, para el panel general */
  @Get('stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  obtenerStats(@CurrentUser() user: UsuarioSesion, @Query() q: PeriodoDto) {
    return this.historial.stats(user, q.desde, q.hasta);
  }

  /** Cambia el estado de una alerta en panico-backend (proxy autenticado) */
  @Patch('alertas/:id/estado')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async cambiarEstado(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { estado: string; motivo?: string },
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.turnos.enTurno('sos', id, user, async () => {
      const motivo = await this.historial.exigirCambio('sos', id, body.estado, body.motivo, user);
      return this.service.cambiarEstadoAlerta(id, body.estado, user.username, user.username, motivo);
    });
  }

  /** Bloquea un usuario de la app por su DNI (proxy a panico-backend) */
  @Patch('usuarios/bloquear')
  @RequiereAccion('validar')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async bloquearUsuario(
    @Body() body: { dni: string; motivo: string; operadorRef?: string; tipo?: string },
    @CurrentUser() user: { username: string },
  ) {
    // Quién bloquea sale de la sesión, no de lo que mande el navegador
    return this.service.bloquearUsuarioPorDni(body.dni, body.motivo, user.username, body.tipo);
  }

  /** Desbloquea un usuario por ID (proxy a panico-backend) */
  @Patch('usuarios/:id/desbloquear')
  @RequiereAccion('validar')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async desbloquearUsuario(
    @Param('id') id: string,
    @CurrentUser() user: { username: string },
  ) {
    return this.service.desbloquearUsuario(+id, user.username);
  }

  /** Genera una contraseña temporal para un vecino que olvidó la suya */
  @Patch('usuarios/:id/restablecer-password')
  @RequiereAccion('validar')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async restablecerPassword(@Param('id', ParseIntPipe) id: number) {
    return this.service.restablecerPassword(id);
  }

  /** Cuentas de la app, por páginas (proxy a panico-backend) */
  @Get('usuarios')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async listarUsuarios(@Query() q: ListarUsuariosAppDto) {
    return this.service.listarUsuariosApp(q);
  }

  /** Historial de bloqueos de un vecino (proxy a panico-backend) */
  @Get('usuarios/:id/bloqueos')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('alertas')
  @ApiBearerAuth()
  async historialBloqueos(@Param('id') id: string) {
    return this.service.historialBloqueosUsuario(+id);
  }
}
