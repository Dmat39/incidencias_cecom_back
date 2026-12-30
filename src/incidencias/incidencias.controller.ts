import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseEnumPipe,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { RequiereAccion } from '../auth/decorators/accion.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { alcanceDe, type UsuarioSesion } from '../auth/alcance';
import { IncidenciasService, TURNOS, type Turno } from './incidencias.service';
import { EvidenciasService } from '../evidencias/evidencias.service';
import { CreateIncidenciaDto } from './dto/create-incidencia.dto';
import {
  UpdateAtencionDto,
  UpdateEstadoDto,
  UpdateIncidenciaDto,
  UpdateSerenosDto,
} from './dto/update-incidencia.dto';
import { FilterIncidenciaDto } from './dto/filter-incidencia.dto';

@ApiTags('Incidencias')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('incidencias')
@Controller('incidencias')
export class IncidenciasController {
  constructor(
    private incidenciasService: IncidenciasService,
    private evidenciasService: EvidenciasService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Listar incidencias con filtros y paginación' })
  findAll(@Query() filters: FilterIncidenciaDto, @CurrentUser() user: UsuarioSesion) {
    return this.incidenciasService.findAll(filters, alcanceDe(user));
  }

  @Get('stats')
  @RequierePermiso('incidencias', 'dashboard')
  @ApiOperation({ summary: 'KPIs y estadísticas del dashboard' })
  getDashboardStats(
    @CurrentUser() user: UsuarioSesion,
    @Query('fechaInicio')    fechaInicio?: string,
    @Query('fechaFin')       fechaFin?: string,
    @Query('tipoCasoIds')    tipoCasoIds?: string,
    @Query('subTipoCasoIds') subTipoCasoIds?: string,
    @Query('areaId', new ParseIntPipe({ optional: true })) areaId?: number,
    @Query('situacionId', new ParseIntPipe({ optional: true })) situacionId?: number,
    @Query('severidadId', new ParseIntPipe({ optional: true })) severidadId?: number,
    @Query('turno', new ParseEnumPipe(TURNOS, { optional: true })) turno?: Turno,
  ) {
    const parsedTipos    = tipoCasoIds    ? tipoCasoIds.split(',').map(Number).filter(Boolean)    : undefined;
    const parsedSubtipos = subTipoCasoIds ? subTipoCasoIds.split(',').map(Number).filter(Boolean) : undefined;
    return this.incidenciasService.getDashboardStats(alcanceDe(user), fechaInicio, fechaFin, parsedTipos, parsedSubtipos, { areaId, situacionId, severidadId, turno });
  }

  @Get('mapa')
  @RequierePermiso('incidencias', 'mapa')
  @ApiOperation({ summary: 'Datos para mapa (lat, lng, estado, tipo)' })
  findMapa(
    @CurrentUser() user: UsuarioSesion,
    @Query('fechaInicio') fechaInicio?: string,
    @Query('fechaFin')    fechaFin?: string,
    @Query('turno')       turno?: string,
  ) {
    return this.incidenciasService.findMapa(alcanceDe(user), fechaInicio, fechaFin, turno);
  }

  @Get('calor')
  @RequierePermiso('incidencias', 'mapa')
  @ApiOperation({ summary: 'Datos para mapa de calor' })
  findCalor(@CurrentUser() user: UsuarioSesion) {
    return this.incidenciasService.findCalor(alcanceDe(user));
  }

  @Get('metricas/operadores')
  @RequierePermiso('incidencias', 'metricas')
  @ApiOperation({ summary: 'Métricas de operadores: ranking, severidad, turno' })
  getMetricasOperadores(
    @CurrentUser() user: UsuarioSesion,
    @Query('fechaInicio') fechaInicio?: string,
    @Query('fechaFin')    fechaFin?: string,
  ) {
    return this.incidenciasService.getMetricasOperadores(alcanceDe(user), fechaInicio, fechaFin);
  }

  @Get('codigo/:codigo')
  @ApiOperation({ summary: 'Buscar por código de incidencia' })
  findByCodigo(@Param('codigo') codigo: string, @CurrentUser() user: UsuarioSesion) {
    return this.incidenciasService.findByCodigo(codigo, alcanceDe(user));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Obtener incidencia por ID' })
  findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.incidenciasService.findOne(id, alcanceDe(user));
  }

  @Post()
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Crear incidencia' })
  @UseInterceptors(
    FileInterceptor('imagen', {
      storage: diskStorage({
        destination: process.env.UPLOAD_DIR ?? './uploads',
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
        },
      }),
    }),
  )
  create(
    @Body() dto: CreateIncidenciaDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.incidenciasService.create(dto, user);
  }

  @Patch(':id')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Actualizar incidencia' })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateIncidenciaDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.incidenciasService.update(id, dto, alcanceDe(user), user.roles);
  }

  @Patch(':id/estado')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Cambiar estado de incidencia' })
  updateEstado(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateEstadoDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.incidenciasService.updateEstado(id, dto, alcanceDe(user));
  }

  @Patch(':id/atencion')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Registrar atención/despacho' })
  updateAtencion(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateAtencionDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.incidenciasService.updateAtencion(id, dto, alcanceDe(user), user.roles);
  }

  @Patch(':id/serenos')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Asignar serenos a incidencia' })
  updateSerenos(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSerenosDto,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.incidenciasService.updateSerenos(id, dto.serenosIds ?? [], alcanceDe(user));
  }

  @Delete(':id')
  @RequiereAccion('eliminar')
  @ApiOperation({ summary: 'Eliminar incidencia' })
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.incidenciasService.remove(id, alcanceDe(user));
  }

  @Post(':id/evidencias')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Subir evidencia a incidencia' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: process.env.UPLOAD_DIR ?? './uploads',
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
        },
      }),
    }),
  )
  uploadEvidencia(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.evidenciasService.create(id, file, user.id, alcanceDe(user));
  }
}
