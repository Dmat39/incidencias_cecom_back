import { BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, ParseIntPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, Length } from 'class-validator';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { correoValido } from '../correo/direcciones';
import { PrismaService } from '../prisma/prisma.service';

const MAX_CORREOS = 20;
const SALIDA = { id: true, nombre: true, correos: true } as const;

class EditarAreaDerivacionDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  @IsString({ message: 'Escribe el nombre del área' })
  @Length(3, 120, { message: 'El nombre del área debe tener entre 3 y 120 letras' })
  nombre?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CORREOS, { message: `Máximo ${MAX_CORREOS} correos por área` })
  @IsString({ each: true })
  correos?: string[];
}

/** Subgerencias que no usan el sistema y los correos donde reciben los casos derivados. */
@ApiTags('Áreas para derivar')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('catalogos')
@Controller('catalogos/areas-derivacion')
export class AreasDerivacionController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequierePermiso('catalogos', 'alertas')
  listar() {
    return this.prisma.areaDerivacion.findMany({ orderBy: { id: 'asc' }, select: SALIDA });
  }

  @Post()
  crear(@Body() { nombre, correos }: EditarAreaDerivacionDto) {
    if (!nombre) throw new BadRequestException('Escribe el nombre del área');
    return this.guardar(() => this.prisma.areaDerivacion.create({ data: { nombre, correos: this.revisar(correos ?? []) }, select: SALIDA }));
  }

  @Patch(':id')
  editar(@Param('id', ParseIntPipe) id: number, @Body() { nombre, correos }: EditarAreaDerivacionDto) {
    return this.guardar(() => this.prisma.areaDerivacion.update({
      where: { id }, data: { nombre, correos: correos && this.revisar(correos) }, select: SALIDA,
    }));
  }

  /** Lo ya derivado conserva el nombre del área y sus correos. */
  @Delete(':id')
  eliminar(@Param('id', ParseIntPipe) id: number) {
    return this.guardar(() => this.prisma.areaDerivacion.delete({ where: { id }, select: SALIDA }));
  }

  private revisar(correos: string[]) {
    return [...new Set(correos.map((c) => {
      const valido = correoValido(c);
      if (!valido) throw new BadRequestException(`Revisa este correo: ${c}`);
      return valido;
    }))];
  }

  private async guardar<T>(accion: () => Promise<T>) {
    try {
      return await accion();
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('Ya existe un área con ese nombre');
      if (e.code === 'P2025') throw new NotFoundException('Esa área ya no existe');
      throw e;
    }
  }
}
