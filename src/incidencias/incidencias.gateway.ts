import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayInit,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { UsuarioSesion } from '../auth/alcance';
import { alcanza, type Ambito, type Aviso } from '../auth/ambito';
import { JwtStrategy, type JwtPayload } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';

const SALA_ADMIN = 'admin';
const SALA_ALERTAS = 'alertas';
const REVISAR_SESION_MS = 60_000;
const salaUsuarios = (areaId: number) => `usuarios:${areaId}`;
const salaArea = (areaId: number) => `area:${areaId}`;

@WebSocketGateway({
  namespace: '/incidencias',
  cors: { origin: '*' },
})
export class IncidenciasGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Namespace;

  private logger = new Logger('IncidenciasGateway');

  /** Quien lleva los turnos de los casos se entera aquí de que se cerró una pestaña */
  alDesconectar?: (socketId: string) => void;
  /** Y aquí, de que a alguien le cambiaron lo que puede ver o hacer */
  alCambiarPermisos?: (user: UsuarioSesion) => void;
  /** Se guardó o eliminó un rol */
  alCambiarRoles?: () => void;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly sesiones: JwtStrategy,
    private readonly prisma: PrismaService,
  ) {}

  /** Valida la sesión y deja al cliente solo en las salas de lo que hoy puede ver. */
  private async ubicar(client: Socket, sesion: JwtPayload) {
    const user = await this.sesiones.validate(sesion);
    const salas = new Set(user.roles.includes('admin') ? [SALA_ADMIN] : user.areaIds.map(salaArea));
    if (user.modulos.includes('usuarios')) salas.add(salaUsuarios(user.areaId));
    if (user.modulos.includes('alertas')) salas.add(SALA_ALERTAS);
    client.data.ambitos = user.ambitos;
    client.data.permisos = JSON.stringify([
      user.areaId, ...[user.roles, user.modulos, user.acciones, user.areaIds, user.ambitos.map((a) => JSON.stringify(a))].map((l) => [...l].sort()),
    ]);
    for (const sala of client.rooms) if (sala !== client.id && !salas.has(sala)) await client.leave(sala);
    await client.join([...salas]);
    return user;
  }

  /** Una revisión a la vez por pestaña: así la última lectura de sus permisos es la que queda. */
  private revisar(client: Socket, avisar = false): Promise<void> {
    client.data.revision = ((client.data.revision as Promise<void>) ?? Promise.resolve()).then(async () => {
      if (!client.connected) return;
      const antes = client.data.permisos;
      try {
        const user = await this.ubicar(client, client.data.sesion);
        const cambio = antes !== client.data.permisos;
        if (cambio) this.alCambiarPermisos?.(user);
        if (cambio || avisar) client.emit('sesion-cambio', {});
      } catch (e: any) {
        if (e instanceof UnauthorizedException) {
          client.emit('sesion-cambio', {}); // su pantalla vuelve al ingreso
          client.disconnect(true);
        } else this.logger.warn(`No se pudo revisar la sesión de ${client.id}: ${e.message}`);
      }
    });
    return client.data.revision;
  }

  /** Aplica ya, en las pestañas abiertas, lo que cambió en los permisos. Solo se avisa a quien le cambió algo. */
  revisarSesiones() {
    for (const socket of this.server?.sockets.values() ?? []) void this.revisar(socket);
  }

  /** Se guardó un rol o una cuenta. Con `usuarioId`, esa persona actualiza su pantalla aunque sus permisos sean los mismos. */
  permisosCambiaron(usuarioId?: number) {
    for (const socket of this.server.sockets.values()) {
      const suya = (socket.data.sesion as JwtPayload).sub === usuarioId;
      if (usuarioId === undefined || suya) void this.revisar(socket, suya);
    }
    if (usuarioId === undefined) this.alCambiarRoles?.();
    this.server.emit('usuarios-cambio', {});
  }

  /** Exige la sesión de CECOM y pone a cada cliente en las salas de lo que puede ver. */
  afterInit(server: Namespace) {
    server.use(async (client, next) => {
      try {
        const payload = await this.jwt.verifyAsync<JwtPayload>(String(client.handshake.auth?.token ?? ''), {
          secret: this.config.getOrThrow<string>('JWT_SECRET'),
        });
        client.data.sesion = payload;
        await this.ubicar(client, payload);
        next();
      } catch {
        next(new Error('no-autorizado'));
      }
    });
  }

  handleConnection(client: Socket) {
    this.logger.log(`Cliente conectado: ${client.id}`);
    void this.revisar(client); // por si algo cambió mientras se conectaba
    // Respaldo: los cambios se aplican al guardarse (permisosCambiaron)
    const revision = setInterval(() => void this.revisar(client), REVISAR_SESION_MS);
    client.once('disconnect', () => clearInterval(revision));
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Cliente desconectado: ${client.id}`);
    this.alDesconectar?.(client.id);
  }

  /** Usuarios con CECOM abierto en este momento, en una o varias pestañas. */
  usuariosEnLinea(): number[] {
    return [...new Set([...this.server.sockets.values()].map((s) => (s.data.sesion as JwtPayload).sub))];
  }

  private paraArea(incidencia: { areaId: number }) {
    return this.server.to([SALA_ADMIN, salaArea(incidencia.areaId)]);
  }

  emitNuevaIncidencia(incidencia: any) {
    this.paraArea(incidencia).emit('nueva-incidencia', incidencia);
  }

  emitIncidenciaActualizada(incidencia: any) {
    this.paraArea(incidencia).emit('incidencia-actualizada', incidencia);
  }

  emitIncidenciaAtendida(incidencia: any) {
    this.paraArea(incidencia).emit('incidencia-atendida', incidencia);
  }

  /** Solo a quienes, por su rol, les toca ese aviso. */
  private aValidadores(aviso: Aviso, evento: string, datos: object) {
    for (const socket of this.server.sockets.values()) {
      if (alcanza((socket.data.ambitos as Ambito[]) ?? [], aviso)) socket.emit(evento, datos);
    }
  }

  emitNuevaAlertaPanico(alertaId: number, aviso: Aviso) {
    this.aValidadores(aviso, 'alerta-panico-nueva', { alertaId });
  }

  emitNuevoReporteApp(payload: { reporteId: number; categoria: string; area?: string }, aviso: Aviso) {
    this.aValidadores(aviso, 'reporte-app-nuevo', payload);
  }

  /** Esa pestaña está conectada y es de esa persona */
  esSocketDe(socketId: string, usuarioId: number) {
    return (this.server.sockets.get(socketId)?.data.sesion as JwtPayload | undefined)?.sub === usuarioId;
  }

  /** Quién tiene abierto un caso; `por` null = quedó libre */
  emitTurno(aviso: Aviso, payload: { clase: string; id: number; por: string | null }) {
    this.aValidadores(aviso, 'caso-turno', payload);
  }

  emitTurnoPerdido(socketIds: string[], payload: { clase: string; id: number; por: string }) {
    if (socketIds.length) this.server.to(socketIds).emit('caso-perdido', payload);
  }

  /** Otra área pasó el caso a la suya */
  emitCasoDerivado(
    payload: { clase: string; id: number; titulo: string; urgente: boolean; area: string; motivo: string; por: string }, aviso: Aviso,
  ) {
    this.aValidadores(aviso, 'caso-derivado', payload);
    this.server.to(SALA_ALERTAS).emit('reporte-app-actualizado', {});
  }

  /** Cómo terminó el correo de una derivación: solo le importa a quien la hizo */
  emitCorreoDerivado(
    usuarioId: number, payload: { clase: string; id: number; destino: string; enviado: boolean; omitidos: number },
  ) {
    for (const socket of this.server.sockets.values()) {
      if ((socket.data.sesion as JwtPayload).sub === usuarioId) socket.emit('correo-derivado', payload);
    }
  }

  /** Un caso ya validado quedó a cargo de esa área */
  emitCasoAsignado(payload: { incidenciaId: number; codigo: string; area: string; por: string }, areaId: number) {
    this.server.to(salaArea(areaId)).emit('caso-asignado', payload);
  }

  /** Administradores y quienes gestionan usuarios de esa área. */
  private paraGestores(areaId: number | null) {
    return this.server.to(areaId === null ? SALA_ADMIN : [SALA_ADMIN, salaUsuarios(areaId)]);
  }

  /** Un trabajador pidió usar otro correo */
  emitCorreoPorAprobar(payload: { nombre: string }, areaId: number | null) {
    this.paraGestores(areaId).emit('correo-por-aprobar', payload);
  }

  emitCorreoResuelto(areaId: number | null) {
    this.paraGestores(areaId).emit('correo-resuelto', {});
  }

  /** Notifica a todos los clientes que un reporte de la app cambió */
  emitReporteAppActualizado(payload: { reporteId: number; estado: string }) {
    this.server.to(SALA_ALERTAS).emit('reporte-app-actualizado', payload);
  }

  /** Notifica a todos los clientes que una alerta del botón de pánico cambió de estado */
  emitAlertaPanicoActualizada(payload: {
    panicAlertId: number;
    estado: string;
    operadorNombre: string;
  }) {
    this.server.to(SALA_ALERTAS).emit('alerta-panico-actualizada', payload);
  }
}
