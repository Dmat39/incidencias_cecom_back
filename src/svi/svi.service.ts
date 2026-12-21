import {
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { AuditoriaService } from '../auditoria/auditoria.service';
import { EventoSviDto } from './dto/evento-svi.dto';

/** Rol CECOM → rol del svi-backend (enum "Rol" de su BD). */
const ROL_SVI: Record<string, string> = {
  admin: 'ADMINISTRATOR',
  validador: 'VALIDATOR',
  supervisor: 'SUPERVISOR',
};

// El primero que tenga el usuario gana: admin cubre todas las rutas del SVI.
const PRIORIDAD = ['admin', 'validador', 'supervisor'];

@Injectable()
export class SviService {
  constructor(
    private jwt: JwtService,
    private config: ConfigService,
    private prisma: PrismaService,
    private incidencias: IncidenciasService,
    private gateway: IncidenciasGateway,
    private auditoria: AuditoriaService,
  ) {}

  /**
   * Emite el token que el svi-backend espera ({ id, rol }), para que el
   * validador entre al SVI con su sesión de CECOM sin un segundo login.
   *
   * El id es el del usuario CECOM: el SVI lo usa como id del usuario en el
   * sistema de incidencias (locked_by, historial del validador).
   */
  emitirToken(usuario: { id: number; roles: string[] }) {
    // Sin secreto solo falla este endpoint; el resto del backend arranca igual.
    if (!this.config.get<string>('SVI_JWT_SECRET')) {
      throw new ServiceUnavailableException('Integración SVI no configurada (SVI_JWT_SECRET)');
    }

    const base = PRIORIDAD.find((r) => usuario.roles.includes(r));
    // Un rol creado desde el panel con el módulo SVI entra como validador.
    const rol = base ? ROL_SVI[base] : 'VALIDATOR';

    return {
      // sub/rlu: payload de srvi_backend (NestJS); id/rol: svi-backend (Express)
      token: this.jwt.sign({ sub: usuario.id, rlu: rol, id: usuario.id, rol }),
      userId: usuario.id,
      rol,
    };
  }

  /**
   * Cada paso de la validación en el SVI queda en la auditoría de CECOM (la
   * única del sistema) a nombre del validador. Al aprobar, además, la
   * incidencia aparece en vivo para los operadores (el SVI la inserta directo
   * en la BD y CECOM no se entera de otra forma).
   */
  async registrarEvento(auth: string | undefined, dto: EventoSviDto) {
    const token = auth?.replace(/^Bearer\s+/i, '') ?? '';
    let payload: { svc?: string };
    try {
      payload = this.jwt.verify(token);
    } catch {
      throw new UnauthorizedException();
    }
    // Un token de validador está firmado con el mismo secreto: solo se
    // acepta el de servicio.
    if (payload.svc !== 'srvi') throw new UnauthorizedException();

    const usuario = dto.usuarioId
      ? await this.prisma.usuario.findUnique({
          where: { id: dto.usuarioId },
          select: { id: true, username: true, email: true },
        })
      : null;
    // CREAR lo hace un sereno (no es usuario CECOM); LIBERAR_REINICIO, el sistema
    const autor =
      usuario?.username ??
      usuario?.email ??
      (dto.accion === 'CREAR'
        ? `Sereno: ${dto.detalles?.nombre_reportante ?? '—'}`
        : dto.usuarioId
          ? `Usuario #${dto.usuarioId}`
          : 'Sistema SVI');

    let incidencia: Awaited<ReturnType<IncidenciasService['findOne']>> | null = null;
    if (dto.accion === 'APROBAR' && dto.incidenciaId) {
      incidencia = await this.incidencias.findOne(dto.incidenciaId).catch(() => null);
      if (incidencia) this.gateway.emitNuevaIncidencia(incidencia);
    }

    await this.auditoria.registrar({
      modulo: 'SVI - Validación',
      accion: dto.accion,
      usuarioAfectado:
        dto.codigoIncidencia ?? `Pre-incidencia ${dto.preincidenciaId.slice(0, 8)}`,
      realizadoPor: autor,
      realizadoPorId: usuario?.id,
      detalles: {
        origen: 'SVI',
        preincidenciaId: dto.preincidenciaId,
        ...(dto.incidenciaId && { id: dto.incidenciaId }),
        ...dto.detalles,
        ...(dto.detalles?.cambios && {
          cambios: await this.auditoria.legibles(dto.detalles.cambios),
        }),
      },
    });
  }
}
