import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { UsuarioSesion } from '../auth/alcance';
import { UsuariosService } from './usuarios.service';
import { CreateUsuarioDto } from './dto/create-usuario.dto';
import { UpdateUsuarioDto } from './dto/update-usuario.dto';

@ApiTags('Usuarios')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('usuarios')
export class UsuariosController {
  constructor(private usuariosService: UsuariosService) {}

  @Get()
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Listar usuarios' })
  findAll(
    @CurrentUser() user: UsuarioSesion,
    @Query('search') search?: string,
    @Query('rol')    rol?: string,
    @Query('estado') estado?: string,
    @Query('page')   page?: string,
    @Query('limit')  limit?: string,
  ) {
    return this.usuariosService.findAll(user, {
      search,
      rol,
      estado,
      page:  page  ? Number(page)  : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('por-vincular')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Cuentas de personas nuevas que falta vincular con Gestionate' })
  porVincular(@CurrentUser() user: UsuarioSesion) {
    return this.usuariosService.porVincular(user);
  }

  @Get(':id')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Obtener usuario por ID' })
  findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.usuariosService.findOne(id, user);
  }

  @Post()
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Crear usuario' })
  create(@Body() dto: CreateUsuarioDto, @CurrentUser() user: UsuarioSesion) {
    return this.usuariosService.create(dto, user);
  }

  @Patch(':id')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Actualizar usuario' })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUsuarioDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.usuariosService.update(id, dto, user);
  }

  @Delete(':id')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Eliminar usuario' })
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.usuariosService.remove(id, user);
  }

  @Get(':id/roles')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Obtener roles del usuario' })
  getRoles(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.usuariosService.getRoles(id, user);
  }

  @Patch(':id/roles')
  @RequierePermiso('usuarios')
  @ApiOperation({ summary: 'Actualizar roles del usuario' })
  updateRoles(
    @Param('id', ParseIntPipe) id: number,
    @Body('roles') roles: string[],
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.usuariosService.updateRoles(id, roles, user);
  }
}
