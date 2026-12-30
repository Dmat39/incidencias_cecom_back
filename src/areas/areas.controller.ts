import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('Áreas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('areas')
export class AreasController {
  constructor(private prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'Listar áreas habilitadas' })
  findAll() {
    return this.prisma.area.findMany({
      where: { habilitado: true },
      orderBy: { id: 'asc' },
      select: { id: true, codigo: true, nombre: true, usaTipos: true, unidadId: true },
    });
  }
}
