import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { IncidenciasService } from '../incidencias/incidencias.service';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { AuditoriaService } from '../auditoria/auditoria.service';
import { SIN_RESTRICCION } from '../auth/alcance';
import { EventoSviDto } from './dto/evento-svi.dto';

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
      incidencia = await this.incidencias.findOne(dto.incidenciaId, SIN_RESTRICCION).catch(() => null);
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
