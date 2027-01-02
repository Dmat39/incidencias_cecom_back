import { BadRequestException, Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { ACCIONES, CATEGORIAS, OTRAS_AREAS, VECINOS } from '../auth/ambito';
import { PrismaService } from '../prisma/prisma.service';

/** Listas vacías en categorias y origenes = todo; en acciones = solo ver. */
export interface AlcanceRol { categorias?: string[]; origenes?: string[]; acciones?: string[] }

const SELECT_ROL = {
  id: true,
  nombre: true,
  descripcion: true,
  categorias: true,
  origenes: true,
  acciones: true,
  permisos: {
    select: {
      permiso: { select: { id: true, nombre: true, descripcion: true } },
    },
    orderBy: { permiso: { nombre: 'asc' } } as any,
  },
  jurisdicciones: {
    select: {
      jurisdiccion: { select: { id: true, nombre: true, codigo: true } },
    },
    orderBy: { jurisdiccion: { nombre: 'asc' } } as any,
  },
  _count: { select: { usuarios: true } },
  createdAt: true,
  updatedAt: true,
};

@Injectable()
export class RolesService {
  constructor(private prisma: PrismaService) {}

  findAll() {
    return this.prisma.rol.findMany({ select: SELECT_ROL, orderBy: { nombre: 'asc' } });
  }

  async findOne(id: number) {
    const rol = await this.prisma.rol.findUnique({ where: { id }, select: SELECT_ROL });
    if (!rol) throw new NotFoundException(`Rol #${id} no encontrado`);
    return rol;
  }

  /** El rol admin es fijo: el sistema lo reconoce por su nombre y sin sus módulos nadie podría administrar. */
  private async editable(id: number) {
    const rol = await this.findOne(id);
    if (rol.nombre === 'admin') throw new ConflictException('El rol admin no se puede modificar');
    return rol;
  }

  /** Dentro de una transacción: dos cambios del mismo rol se guardan uno tras otro. */
  private reservar(id: number) {
    return this.prisma.$queryRaw`SELECT 1 FROM "roles" WHERE "id" = ${id} FOR UPDATE`;
  }

  private async validarPermisos(permisoIds: number[] | undefined) {
    const ids = Array.isArray(permisoIds) ? [...new Set(permisoIds)] : [];
    if (!ids.length) throw new BadRequestException('Elige al menos un módulo');
    const n = ids.every(Number.isInteger) ? await this.prisma.permiso.count({ where: { id: { in: ids } } }) : 0;
    if (n !== ids.length) throw new BadRequestException('Hay módulos que no existen');
    return ids;
  }

  private async validarJurisdicciones(jurisdiccionIds: number[] | undefined) {
    const ids = Array.isArray(jurisdiccionIds) ? [...new Set(jurisdiccionIds)] : [];
    const n = ids.every(Number.isInteger) ? await this.prisma.jurisdiccion.count({ where: { id: { in: ids } } }) : -1;
    if (n !== ids.length) throw new BadRequestException('Hay jurisdicciones que no existen');
    return ids;
  }

  /** Solo devuelve las listas que vinieron, ya comprobadas. */
  private async validarAlcance(dto: AlcanceRol) {
    const areas = dto.origenes ? await this.prisma.area.findMany({ select: { codigo: true } }) : [];
    const validos: Record<keyof AlcanceRol, readonly string[]> = {
      categorias: CATEGORIAS, acciones: ACCIONES, origenes: [VECINOS, OTRAS_AREAS, ...areas.map((a) => a.codigo)],
    };
    const data: AlcanceRol = {};
    for (const campo of Object.keys(validos) as (keyof AlcanceRol)[]) {
      const lista = dto[campo];
      if (lista === undefined) continue;
      if (!Array.isArray(lista) || lista.some((v) => !validos[campo].includes(v))) {
        throw new BadRequestException(`Hay opciones que no existen en ${campo}`);
      }
      data[campo] = [...new Set(lista)];
    }
    return data;
  }

  async create(dto: { nombre: string; descripcion?: string; permisoIds?: number[]; jurisdiccionIds?: number[] } & AlcanceRol) {
    const nombre = String(dto.nombre ?? '').toLowerCase().trim();
    if (!nombre) throw new BadRequestException('El nombre es obligatorio');
    const permisoIds = await this.validarPermisos(dto.permisoIds);
    const jurisdiccionIds = await this.validarJurisdicciones(dto.jurisdiccionIds);
    const alcance = await this.validarAlcance(dto);
    // Se compara ya normalizado: si no, crear 'SDAS' no detecta el 'sdas'
    // existente y revienta más abajo con un error crudo de Prisma.
    const exists = await this.prisma.rol.findFirst({ where: { nombre } });
    if (exists) throw new ConflictException(`El rol '${nombre}' ya existe`);

    return this.prisma.rol.create({
      data: {
        nombre,
        descripcion: dto.descripcion,
        acciones: [...ACCIONES],
        ...alcance,
        permisos: { create: permisoIds.map((permisoId) => ({ permisoId })) },
        jurisdicciones: { create: jurisdiccionIds.map((jurisdiccionId) => ({ jurisdiccionId })) },
      },
      select: SELECT_ROL,
    });
  }

  async update(id: number, dto: { nombre?: string; descripcion?: string } & AlcanceRol) {
    await this.editable(id);
    const data: any = await this.validarAlcance(dto);
    if (dto.nombre !== undefined) {
      const nombre = String(dto.nombre).toLowerCase().trim();
      if (!nombre) throw new BadRequestException('El nombre es obligatorio');
      const exists = await this.prisma.rol.findFirst({
        where: { nombre, NOT: { id } },
      });
      if (exists) throw new ConflictException(`El rol '${nombre}' ya existe`);
      data.nombre = nombre;
    }
    if (dto.descripcion !== undefined) data.descripcion = dto.descripcion;
    return this.prisma.rol.update({ where: { id }, data, select: SELECT_ROL });
  }

  async remove(id: number) {
    await this.editable(id);
    const rol = await this.prisma.rol.findUnique({
      where: { id },
      include: { _count: { select: { usuarios: true } } },
    });
    if (!rol) throw new NotFoundException(`Rol #${id} no encontrado`);
    if ((rol as any)._count.usuarios > 0) {
      throw new ConflictException(
        `No se puede eliminar: hay ${(rol as any)._count.usuarios} usuario(s) con este rol`,
      );
    }
    await this.prisma.rolPermiso.deleteMany({ where: { rolId: id } });
    return this.prisma.rol.delete({ where: { id } });
  }

  async asignarPermisos(id: number, permisoIds: number[]) {
    await this.editable(id);
    const ids = await this.validarPermisos(permisoIds);
    await this.prisma.$transaction([
      this.reservar(id),
      this.prisma.rolPermiso.deleteMany({ where: { rolId: id } }),
      this.prisma.rolPermiso.createMany({ data: ids.map((permisoId) => ({ rolId: id, permisoId })) }),
    ]);
    return this.findOne(id);
  }

  async asignarJurisdicciones(id: number, jurisdiccionIds: number[]) {
    await this.editable(id);
    const ids = await this.validarJurisdicciones(jurisdiccionIds);
    await this.prisma.$transaction([
      this.reservar(id),
      this.prisma.rolJurisdiccion.deleteMany({ where: { rolId: id } }),
      this.prisma.rolJurisdiccion.createMany({ data: ids.map((jurisdiccionId) => ({ rolId: id, jurisdiccionId })) }),
    ]);
    return this.findOne(id);
  }

  findAllPermisos() {
    return this.prisma.permiso.findMany({ orderBy: { nombre: 'asc' } });
  }
}
