import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { GestionateService } from './gestionate.service';

@ApiTags('Gestionate')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('gestionate')
export class GestionateController {
  constructor(private readonly gestionateService: GestionateService) {}

  @Post('sincronizar')
  @HttpCode(200)
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Traer ahora los cambios de Gestionate' })
  sincronizar() {
    return this.gestionateService.sincronizar();
  }

  @Get('personal/buscar-nombre')
  @RequierePermiso('incidencias', 'usuarios')
  @ApiOperation({ summary: 'Buscar personal activo por nombre o apellido' })
  buscarPorNombre(@Query('q') q?: string) {
    if (!q || q.trim().length < 2) return [];
    return this.gestionateService.buscarPorNombre(q);
  }

  @Get('personal/:dni')
  @RequierePermiso('incidencias', 'usuarios')
  @ApiOperation({ summary: 'Buscar personal activo por DNI' })
  buscarPorDni(@Param('dni') dni: string) {
    return this.gestionateService.buscarPorDni(dni);
  }
}
