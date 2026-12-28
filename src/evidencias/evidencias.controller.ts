import {
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { RequiereAccion } from '../auth/decorators/accion.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { alcanceDe, type UsuarioSesion } from '../auth/alcance';
import { EvidenciasService } from './evidencias.service';

@ApiTags('Evidencias')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('incidencias')
@Controller('evidencias')
export class EvidenciasController {
  constructor(private evidenciasService: EvidenciasService) {}

  @Post('upload/:incidenciaId')
  @RequiereAccion('editar')
  @ApiOperation({ summary: 'Subir evidencia' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: process.env.UPLOAD_DIR ?? './uploads',
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
        },
      }),
      limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
    }),
  )
  upload(
    @Param('incidenciaId', ParseIntPipe) incidenciaId: number,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: UsuarioSesion,
  ) {
    return this.evidenciasService.create(incidenciaId, file, user.id, alcanceDe(user));
  }

  @Get('incidencia/:incidenciaId')
  @ApiOperation({ summary: 'Listar evidencias de una incidencia' })
  findByIncidencia(@Param('incidenciaId', ParseIntPipe) incidenciaId: number, @CurrentUser() user: UsuarioSesion) {
    return this.evidenciasService.findByIncidencia(incidenciaId, alcanceDe(user));
  }

  @Get(':id/archivo')
  @ApiOperation({ summary: 'Abrir el archivo de una evidencia' })
  async archivo(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion, @Res() res: Response) {
    const ruta = await this.evidenciasService.archivo(id, alcanceDe(user));
    // sandbox: un archivo subido nunca se ejecuta como página del sistema
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, max-age=3600' });
    res.sendFile(ruta, { dotfiles: 'allow' });
  }

  @Delete(':id')
  @RequiereAccion('eliminar')
  @ApiOperation({ summary: 'Eliminar evidencia' })
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: UsuarioSesion) {
    return this.evidenciasService.remove(id, alcanceDe(user));
  }
}
