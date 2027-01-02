import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { areaPropia, type UsuarioSesion } from '../auth/alcance';
import { contiene, permisosDe } from '../auth/ambito';
import { GestionateService } from '../gestionate/gestionate.service';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUsuarioDto } from './dto/create-usuario.dto';
import { UpdateUsuarioDto } from './dto/update-usuario.dto';

const SELECT_USUARIO = {
  id: true,
  nombres: true,
  apellidos: true,
  email: true,
  username: true,
  habilitado: true,
  dni: true,
  cargoAutoridad: true,
  dniPendiente: true,
  personal: { select: { estado: true, cargo: true, subgerencia: true } },
  areaId: true,
  area: { select: { id: true, codigo: true, nombre: true } },
  medioId: true,
  medio: { select: { id: true, descripcion: true } },
  roles: { include: { rol: { select: { id: true, nombre: true } } } },
  createdAt: true,
  updatedAt: true,
};

/** Permisos sin pantalla: no cuentan al comparar qué puede entregar cada quien. */
const MODULOS_RETIRADOS = ['serenos', 'svi'];

/** Cuentas que hoy no pueden ingresar; mismas reglas que bloqueoGestionate(). */
const SIN_ACCESO: Prisma.UsuarioWhereInput = {
  OR: [
    { habilitado: false },
    { dni: null, cargoAutoridad: null, dniPendiente: null, OR: [{ username: null }, { username: { not: 'admin' } }] },
    { dni: { not: null }, personal: { estado: { not: 'ACTIVO' } } },
  ],
};

@Injectable()
export class UsuariosService {
  constructor(
    private prisma: PrismaService,
    private gestionate: GestionateService,
    private gateway: IncidenciasGateway,
  ) {}

  private async resolveRoleIds(roleNames: string[]): Promise<number[]> {
    const nombres = [...new Set(roleNames)];
    const roles = await this.prisma.rol.findMany({
      where: { nombre: { in: nombres } },
      select: { id: true, nombre: true },
    });
    // Un nombre mal escrito no debe dejar al usuario sin ese rol en silencio
    if (roles.length !== nombres.length) {
      const encontrados = new Set(roles.map((r) => r.nombre));
      const faltantes = nombres.filter((n) => !encontrados.has(n));
      throw new BadRequestException(`Roles inexistentes: ${faltantes.join(', ')}`);
    }
    return roles.map((r) => r.id);
  }

  /**
   * Quien no es admin solo gestiona cuentas de su área, y nunca la de un admin:
   * si no, bastaría con cambiarle la contraseña para entrar como él.
   */
  private async gestionable(id: number, autor: UsuarioSesion) {
    const usuario = await this.findOne(id, autor);
    if (!autor.roles.includes('admin') && usuario.roles.some((r) => r.rol.nombre === 'admin')) {
      throw new ForbiddenException('Solo un administrador puede modificar la cuenta de un administrador');
    }
    return usuario;
  }

  /** Valida los roles pedidos y devuelve sus ids. Nadie entrega más permisos de los que tiene. */
  private async rolesPara(nombres: string[], actuales: string[], autor: UsuarioSesion, propia: boolean) {
    const pedidos = [...new Set(nombres)];
    if (!pedidos.length) throw new BadRequestException('Elige al menos un rol');
    const ids = await this.resolveRoleIds(pedidos);
    const nuevos = pedidos.filter((n) => !actuales.includes(n));
    const cambia = nuevos.length > 0 || actuales.some((n) => !pedidos.includes(n));
    if (propia && cambia) throw new ForbiddenException('No puedes cambiar tus propios roles');
    if (!nuevos.length || autor.roles.includes('admin')) return ids;

    const roles = await this.prisma.rol.findMany({
      where: { nombre: { in: nuevos } },
      include: { permisos: { select: { permiso: { select: { nombre: true } } } }, jurisdicciones: { select: { jurisdiccionId: true } } },
    });
    const permitidos = [...autor.modulos, ...MODULOS_RETIRADOS];
    const excede = roles.find((r) => {
      const { acciones, ambitos } = permisosDe([r]);
      return r.nombre === 'admin' || r.permisos.some((p) => !permitidos.includes(p.permiso.nombre))
        || acciones.some((a) => !autor.acciones.includes(a)) || ambitos.some((a) => !contiene(autor.ambitos, a));
    });
    if (excede) throw new ForbiddenException(`No puedes asignar el rol "${excede.nombre}": tiene más permisos que tú`);
    return ids;
  }

  /** Solo un admin mueve usuarios de área: si no, cualquiera se daría acceso a otra. */
  private async validarArea(areaId: number | undefined, areaActual: number, autor: UsuarioSesion) {
    if (areaId === undefined || areaId === areaActual) return;
    if (!autor.roles.includes('admin')) {
      throw new ForbiddenException('Solo un administrador puede asignar otra área');
    }
    const area = await this.prisma.area.findFirst({ where: { id: areaId, habilitado: true }, select: { id: true } });
    if (!area) throw new BadRequestException(`El área #${areaId} no existe o está deshabilitada`);
  }

  /** Entra sin que Gestionate la controle: solo un admin la habilita, y con nombre completo. */
  private autoridad(dto: { cargoAutoridad?: string | null; nombres?: string | null; apellidos?: string | null }, autor: UsuarioSesion) {
    if (!autor.roles.includes('admin')) {
      throw new ForbiddenException('Solo un administrador puede dar acceso a una autoridad sin Gestionate');
    }
    const [cargo, nombres, apellidos] = [dto.cargoAutoridad, dto.nombres, dto.apellidos].map((t) => t?.trim() ?? '');
    if (!cargo || !nombres || !apellidos) throw new BadRequestException('Escribe el cargo, los nombres y los apellidos');
    return { cargo, nombres, apellidos, areaId: null };
  }

  /** Persona activa en Gestionate y sin otra cuenta. */
  private async personaPara(dni: string, usuarioId?: number) {
    const persona = await this.gestionate.buscarPorDni(dni);
    await this.sinOtraCuenta(dni, usuarioId);
    return persona;
  }

  private async sinOtraCuenta(dni: string, usuarioId?: number) {
    const otra = await this.prisma.usuario.findFirst({
      where: { id: { not: usuarioId }, OR: [{ dni }, { dniPendiente: dni }] }, select: { username: true },
    });
    if (otra) throw new ConflictException(`Esa persona ya tiene la cuenta "${otra.username}"`);
  }

  /** Persona nueva que Gestionate aún no tiene. Entra desde ya: solo un admin la crea, y le queda el aviso de vincularla. */
  private async nuevaPersona(
    dto: { dniPendiente?: string; nombres?: string | null; apellidos?: string | null }, autor: UsuarioSesion, usuarioId?: number,
  ) {
    if (!autor.roles.includes('admin')) {
      throw new ForbiddenException('Solo un administrador puede dar acceso a una persona sin vincular');
    }
    const [nombres, apellidos] = [dto.nombres, dto.apellidos].map((t) => t?.trim() ?? '');
    if (!nombres || !apellidos) throw new BadRequestException('Escribe los nombres y los apellidos');
    const dni = dto.dniPendiente!;
    // Si está cesada o Gestionate no responde, este error sale tal cual: no es una persona nueva
    const existe = await this.gestionate.buscarPorDni(dni).catch((e) => {
      if (e instanceof NotFoundException) return null;
      throw e;
    });
    if (existe) throw new ConflictException('Esa persona ya está en Gestionate: búscala por su DNI');
    await this.sinOtraCuenta(dni, usuarioId);
    return { nombres, apellidos, areaId: null };
  }

  /** Lo que le falta terminar al administrador. `persona`: ya figura en Gestionate y se puede vincular. */
  async porVincular(autor: UsuarioSesion) {
    if (!autor.roles.includes('admin')) return [];
    const cuentas = await this.prisma.usuario.findMany({
      where: { dniPendiente: { not: null }, habilitado: true }, orderBy: { id: 'asc' },
      select: { id: true, username: true, nombres: true, apellidos: true, dniPendiente: true, createdAt: true },
    });
    const personas = new Map((await this.prisma.personal.findMany({
      where: { dni: { in: cuentas.map((c) => c.dniPendiente!) }, estado: 'ACTIVO' },
      select: { dni: true, nombres: true, apellidos: true, cargo: true, subgerencia: true },
    })).map((p) => [p.dni, p]));
    return cuentas.map(({ dniPendiente, ...c }) => ({ ...c, dni: dniPendiente, persona: personas.get(dniPendiente!) ?? null }));
  }

  async findAll(
    autor: UsuarioSesion,
    filters?: { search?: string; rol?: string; estado?: string; page?: number; limit?: number },
  ) {
    const page  = filters?.page  ?? 1;
    const limit = filters?.limit ?? 20;
    const skip  = (page - 1) * limit;

    const where: Prisma.UsuarioWhereInput = { ...areaPropia(autor) };
    if (filters?.rol) where.roles = { some: { rol: { nombre: filters.rol } } };
    // Quien pide la lista tiene CECOM abierto, aunque su conexión en vivo aún se esté abriendo
    const conectados = [...new Set([autor.id, ...this.gateway.usuariosEnLinea()])];
    if (filters?.estado === 'en_linea') where.id = { in: conectados };
    if (filters?.estado === 'sin_rol') where.roles = { none: {} };
    if (filters?.estado === 'sin_acceso') where.AND = SIN_ACCESO;
    if (filters?.estado === 'por_vincular') where.dniPendiente = { not: null };
    if (filters?.estado === 'con_acceso') {
      where.AND = {
        habilitado: true,
        OR: [{ personal: { estado: 'ACTIVO' } }, { dni: null, username: 'admin' }, { dni: null, cargoAutoridad: { not: null } }, { dniPendiente: { not: null } }],
      };
    }
    if (filters?.search?.trim()) {
      const q = filters.search.trim();
      where.OR = [
        { username:  { contains: q, mode: 'insensitive' } },
        { nombres:   { contains: q, mode: 'insensitive' } },
        { apellidos: { contains: q, mode: 'insensitive' } },
        { email:     { contains: q, mode: 'insensitive' } },
        { dni:       { startsWith: q } },
        { dniPendiente: { startsWith: q } },
      ];
    }

    const [usuarios, total, enLinea] = await Promise.all([
      this.prisma.usuario.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' }, select: SELECT_USUARIO }),
      this.prisma.usuario.count({ where }),
      this.prisma.usuario.count({ where: { ...areaPropia(autor), id: { in: conectados } } }),
    ]);

    const ingresos = await this.prisma.auditoriaUsuario.groupBy({
      by: ['usuarioAfectadoId'],
      where: { modulo: 'Sesión', accion: 'LOGIN', usuarioAfectadoId: { in: usuarios.map((u) => u.id) } },
      _max: { createdAt: true },
    });
    const ultimoIngreso = new Map(ingresos.map((i) => [i.usuarioAfectadoId, i._max.createdAt]));
    const data = usuarios.map((u) => ({
      ...u,
      enLinea: conectados.includes(u.id),
      ultimoIngreso: ultimoIngreso.get(u.id) ?? null,
    }));

    return { data, meta: { total, enLinea, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: number, autor: UsuarioSesion) {
    const usuario = await this.prisma.usuario.findFirst({
      where: { id, ...areaPropia(autor) },
      select: SELECT_USUARIO,
    });
    if (!usuario) throw new NotFoundException(`Usuario #${id} no encontrado`);
    return usuario;
  }

  async create(dto: CreateUsuarioDto, autor: UsuarioSesion) {
    if (!dto.dni && !dto.cargoAutoridad && !dto.dniPendiente) throw new BadRequestException('Busca a la persona por su DNI');
    const pendiente = !dto.dni && !dto.cargoAutoridad;
    const persona = dto.dni ? await this.personaPara(dto.dni)
      : pendiente ? { ...(await this.nuevaPersona(dto, autor)), cargo: null } : this.autoridad(dto, autor);
    const areaId = dto.areaId ?? persona.areaId ?? autor.areaId;
    await this.validarArea(areaId, autor.areaId, autor);
    const exists = await this.prisma.usuario.findFirst({
      where: { OR: [{ email: dto.email }, { username: dto.username ?? '' }] },
    });
    if (exists) throw new ConflictException('Email o username ya registrado');

    const hashed = await bcrypt.hash(dto.password, 10);
    const { roles, password, ...rest } = dto;

    const roleIds = await this.rolesPara(roles ?? [], [], autor, false);

    const creado = await this.prisma.usuario.create({
      data: {
        ...rest,
        cargoAutoridad: dto.dni ? null : persona.cargo,
        dniPendiente: pendiente ? dto.dniPendiente : null,
        nombres: persona.nombres,
        apellidos: persona.apellidos,
        areaId,
        password: hashed,
        roles: { create: roleIds.map((rolId) => ({ rolId })) },
      },
      select: SELECT_USUARIO,
    });
    this.gateway.permisosCambiaron(creado.id);
    return creado;
  }

  async update(id: number, dto: UpdateUsuarioDto, autor: UsuarioSesion) {
    const actual = await this.gestionable(id, autor);
    await this.validarArea(dto.areaId, actual.areaId, autor);
    const { roles, password, ...rest } = dto;
    const data: any = { ...rest };
    delete data.dniPendiente;
    if (dto.dni && dto.dni !== actual.dni) {
      // Cambiar la persona de una cuenta permitiría saltarse la baja de Gestionate
      if (!autor.roles.includes('admin')) {
        throw new ForbiddenException('Solo un administrador puede vincular una cuenta con Gestionate');
      }
      const persona = await this.personaPara(dto.dni, id);
      data.nombres = persona.nombres;
      data.apellidos = persona.apellidos;
      data.cargoAutoridad = null;
      data.dniPendiente = null;
    } else if (!actual.dni && dto.dniPendiente && dto.dniPendiente !== actual.dniPendiente) {
      const nueva = await this.nuevaPersona({ nombres: actual.nombres, apellidos: actual.apellidos, ...dto }, autor, id);
      delete data.dni;
      Object.assign(data, { dniPendiente: dto.dniPendiente, cargoAutoridad: null, nombres: nueva.nombres, apellidos: nueva.apellidos });
    } else {
      delete data.dni;
      const cargo = dto.cargoAutoridad?.trim() || null;
      if (actual.dni) {
        delete data.nombres;
        delete data.apellidos;
        delete data.cargoAutoridad;
      } else if (dto.cargoAutoridad !== undefined && cargo !== actual.cargoAutoridad) {
        if (cargo) {
          const a = this.autoridad({ nombres: actual.nombres, apellidos: actual.apellidos, ...dto }, autor);
          Object.assign(data, { cargoAutoridad: a.cargo, dniPendiente: null, nombres: a.nombres, apellidos: a.apellidos });
        } else {
          if (!autor.roles.includes('admin')) throw new ForbiddenException('Solo un administrador puede quitar el cargo de una autoridad');
          data.cargoAutoridad = null;
        }
      } else {
        delete data.cargoAutoridad;
      }
    }
    if (dto.habilitado === false && id === autor.id) {
      throw new ForbiddenException('No puedes deshabilitar tu propia cuenta');
    }
    if (dto.email || dto.username) {
      const repetido = await this.prisma.usuario.findFirst({
        where: {
          id: { not: id },
          OR: [...(dto.email ? [{ email: dto.email }] : []), ...(dto.username ? [{ username: dto.username }] : [])],
        },
        select: { id: true },
      });
      if (repetido) throw new ConflictException('Email o username ya registrado');
    }
    if (password) data.password = await bcrypt.hash(password, 10);

    if (roles !== undefined) {
      const roleIds = await this.rolesPara(roles, actual.roles.map((r) => r.rol.nombre), autor, id === autor.id);
      data.roles = { deleteMany: {}, create: roleIds.map((rolId) => ({ rolId })) };
    }

    // De uno en uno: si dos personas guardan la misma cuenta a la vez, queda el último cambio y no una mezcla
    const [, guardado] = await this.prisma.$transaction([
      this.prisma.$queryRaw`SELECT 1 FROM "usuarios" WHERE "id" = ${id} FOR UPDATE`,
      this.prisma.usuario.update({ where: { id }, data, select: SELECT_USUARIO }),
    ]);
    this.gateway.permisosCambiaron(id);
    return guardado;
  }

  async remove(id: number, autor: UsuarioSesion) {
    if (id === autor.id) throw new ForbiddenException('No puedes eliminar tu propia cuenta');
    await this.gestionable(id, autor);
    const eliminado = await this.prisma.usuario.delete({ where: { id }, select: SELECT_USUARIO });
    this.gateway.permisosCambiaron(id);
    return eliminado;
  }

  async getRoles(id: number, autor: UsuarioSesion) {
    await this.findOne(id, autor);
    return this.prisma.usuarioRol.findMany({
      where: { usuarioId: id },
      include: { rol: true },
    });
  }

  async updateRoles(id: number, roleNames: string[], autor: UsuarioSesion) {
    // Prisma ignora `in: undefined`: sin esta validación se asignarían todos los roles
    if (!Array.isArray(roleNames) || !roleNames.every((r) => typeof r === 'string')) {
      throw new BadRequestException('roles debe ser un array de strings');
    }
    await this.update(id, { roles: roleNames }, autor);
    return this.getRoles(id, autor);
  }
}
