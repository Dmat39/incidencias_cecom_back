import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import type { UsuarioSesion } from './alcance';
import { Intentos } from '../common/intentos';
import { LoginDto } from './dto/login.dto';
import { getModulosForRoles } from './constants/role-permissions';
import { AuditoriaService } from '../auditoria/auditoria.service';
import { bloqueoGestionate } from '../gestionate/personal';

const VENTANA_LOGIN_MS = 15 * 60_000;

@Injectable()
export class AuthService {
  private readonly porEquipo = new Intentos(5, VENTANA_LOGIN_MS);
  private readonly porCuenta = new Intentos(30, VENTANA_LOGIN_MS);
  private readonly porIp = new Intentos(100, VENTANA_LOGIN_MS); // toda la central puede salir con la misma IP

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private config: ConfigService,
    private auditoria: AuditoriaService,
  ) {}

  async login(dto: LoginDto, ip?: string) {
    // Por cuenta y equipo, para que nadie pueda dejar fuera a otro equivocándose a propósito
    const claves = [`${String(dto.username).toLowerCase()}|${ip}`, String(dto.username).toLowerCase(), `ip|${ip}`];
    this.porEquipo.contar(claves[0]);
    this.porCuenta.contar(claves[1]);
    this.porIp.contar(claves[2]);
    // Sin filtrar por habilitado: así la auditoría distingue "usuario
    // deshabilitado" de "no existe". Al usuario se le responde lo mismo.
    const usuario = await this.prisma.usuario.findFirst({
      where: {
        OR: [{ username: dto.username }, { email: dto.username }],
      },
      include: { roles: { include: { rol: true } }, personal: { select: { estado: true } } },
    });

    const bloqueo = usuario && bloqueoGestionate(usuario);
    const motivo = !usuario
      ? 'Usuario no existe'
      : !usuario.habilitado
        ? 'Usuario deshabilitado'
        : !(await bcrypt.compare(dto.password, usuario.password))
          ? 'Contraseña incorrecta'
          : (bloqueo?.motivo ?? null);
    if (!usuario || motivo) {
      this.auditoria.registrarSinFallar({
        modulo: 'Sesión',
        accion: 'LOGIN_FALLIDO',
        usuarioAfectado: String(dto.username).slice(0, 100),
        usuarioAfectadoId: usuario?.id,
        realizadoPor: String(dto.username).slice(0, 100),
        detalles: { motivo, ip },
      });
      // Solo se explica el motivo a quien ya demostró ser el dueño de la cuenta
      throw new UnauthorizedException(
        bloqueo && motivo === bloqueo.motivo ? bloqueo.mensaje : 'Credenciales incorrectas',
      );
    }

    this.porEquipo.olvidar(claves[0]);
    this.porCuenta.olvidar(claves[1]);
    this.porIp.devolver(claves[2]);

    const roles = usuario.roles.map((ur) => ur.rol.nombre);
    const tokens = await this.generateTokens(usuario.id, usuario.username!, roles);
    this.auditoria.registrarSinFallar({
      modulo: 'Sesión',
      accion: 'LOGIN',
      usuarioAfectado: usuario.username ?? usuario.email,
      usuarioAfectadoId: usuario.id,
      realizadoPor: usuario.username ?? usuario.email,
      realizadoPorId: usuario.id,
      detalles: { roles, ip },
    });

    return {
      usuario: {
        id: usuario.id,
        nombres: usuario.nombres,
        apellidos: usuario.apellidos,
        email: usuario.email,
        username: usuario.username,
        roles,
      },
      ...tokens,
    };
  }

  async refresh(usuarioId: number, oldRefreshToken: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id: usuarioId, habilitado: true },
      include: { roles: { include: { rol: true } }, personal: { select: { estado: true } } },
    });
    if (!usuario || bloqueoGestionate(usuario)) throw new ForbiddenException();

    // Revocar token anterior
    await this.prisma.refreshToken.updateMany({
      where: { token: oldRefreshToken },
      data: { revokedAt: new Date() },
    });

    const roles = usuario.roles.map((ur) => ur.rol.nombre);
    return this.generateTokens(usuario.id, usuario.username!, roles);
  }

  async me(user: UsuarioSesion) {
    const [area, datos] = await Promise.all([
      this.prisma.area.findUnique({
        where: { id: user.areaId },
        select: { id: true, codigo: true, nombre: true, usaTipos: true, unidadId: true },
      }),
      this.prisma.usuario.findUnique({ where: { id: user.id }, select: { nombres: true, apellidos: true, email: true } }),
    ]);

    // Los módulos los calcula ya JwtStrategy contra la BD. Se reutilizan tal
    // cual para que el menú del front y RolesGuard nunca puedan divergir.
    const modulosPermitidos = user.modulos ?? getModulosForRoles(user.roles);

    return {
      id: user.id,
      username: user.username,
      ...datos,
      roles: user.roles,
      modulosPermitidos,
      acciones: user.acciones,
      area,
    };
  }

  async logout(refreshToken: string) {
    // Prisma ignora un filtro undefined: sin esta validación se revocarían todos los tokens
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new BadRequestException('refreshToken es requerido');
    }
    await this.prisma.refreshToken.updateMany({
      where: { token: refreshToken },
      data: { revokedAt: new Date() },
    });
    return { message: 'Sesión cerrada' };
  }

  private async generateTokens(
    usuarioId: number,
    username: string,
    roles: string[],
  ) {
    const payload = { sub: usuarioId, username, roles };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.config.get('JWT_SECRET'),
        expiresIn: this.config.get('JWT_EXPIRES_IN'),
      }),
      this.jwtService.signAsync(
        { sub: usuarioId },
        {
          secret: this.config.get('JWT_REFRESH_SECRET'),
          expiresIn: this.config.get('JWT_REFRESH_EXPIRES_IN'),
        },
      ),
    ]);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await this.prisma.refreshToken.upsert({
      where: { token: refreshToken },
      create: { token: refreshToken, usuarioId, expiresAt },
      update: { usuarioId, expiresAt, revokedAt: null },
    });

    return { accessToken, refreshToken };
  }
}
