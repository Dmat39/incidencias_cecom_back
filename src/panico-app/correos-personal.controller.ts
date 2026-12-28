import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { UsuarioSesion } from '../auth/alcance';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CorreoService } from '../correo/correo.service';
import { correoDeVecino } from './correo-codigo';
import { CorreosPersonalService } from './correos-personal.service';
import { CambiarCorreoDto } from './dto/cambiar-correo.dto';
import { CodigoVecinoDto } from './dto/codigo-vecino.dto';
import { EnviarCodigoDto } from './dto/enviar-codigo.dto';
import { LlaveAppGuard } from './llave-app.guard';

@ApiTags('Correos del personal')
@Controller('panico-app')
export class CorreosPersonalController {
  constructor(private readonly correos: CorreosPersonalService, private readonly correo: CorreoService) {}

  @Get('webhook/personal/:dni/correo')
  @UseGuards(LlaveAppGuard)
  consultar(@Param('dni') dni: string) {
    return this.correos.consultar(dni);
  }

  @Post('webhook/personal/:dni/correo')
  @UseGuards(LlaveAppGuard)
  pedirCambio(@Param('dni') dni: string, @Body() dto: CambiarCorreoDto) {
    return this.correos.pedirCambio(dni, dto.correo);
  }

  @Post('webhook/personal/:dni/enviar-codigo')
  @UseGuards(LlaveAppGuard)
  enviarCodigo(@Param('dni') dni: string, @Body() dto: EnviarCodigoDto) {
    return this.correos.enviarCodigo(dni, dto);
  }

  /** Código para que un vecino confirme su correo al registrarse */
  @Post('webhook/vecinos/enviar-codigo')
  @HttpCode(200)
  @UseGuards(LlaveAppGuard)
  async codigoVecino(@Body() dto: CodigoVecinoDto) {
    await this.correo.enviar({ para: dto.correo, ...correoDeVecino(dto.nombres, dto.codigo, dto.minutos) });
    return { ok: true };
  }

  @Get('correos')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  pendientes(@CurrentUser() user: UsuarioSesion) {
    return this.correos.pendientes(user);
  }

  @Patch('correos/:id/aprobar')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  aprobar(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.correos.aprobar(id, user);
  }

  @Patch('correos/:id/rechazar')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @RequierePermiso('usuarios')
  @ApiBearerAuth()
  rechazar(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.correos.rechazar(id, user);
  }
}
