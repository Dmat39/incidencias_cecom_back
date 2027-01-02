import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { from, Observable, switchMap, tap } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { AuditoriaService, AccionAuditoria } from './auditoria.service';
import { REGLAS, Regla } from './auditoria.reglas';

const METHOD_ACTION: Record<string, AccionAuditoria> = {
  POST:   'CREAR',
  PATCH:  'EDITAR',
  PUT:    'EDITAR',
  DELETE: 'ELIMINAR',
};

/** /api/v1/incidencias/5?x=1 → incidencias/5 */
function rutaRelativa(url: string) {
  return url.split('?')[0].replace(/^\/?api\/v\d+\//, '').replace(/\/+$/, '');
}

/** Primer número de la ruta: el id del recurso (incidencias/5/estado → 5). */
function idDeRuta(ruta: string) {
  const m = /\/(\d+)(\/|$)/.exec(ruta);
  return m ? Number(m[1]) : undefined;
}

/**
 * Registra toda mutación hecha por un usuario autenticado: quién, cuándo,
 * desde qué IP y qué cambió (antes → después) cuando se puede leer el
 * registro. Las reglas por ruta están en auditoria.reglas.ts.
 */
@Injectable()
export class AuditoriaInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditoriaInterceptor.name);

  constructor(
    private readonly auditoriaService: AuditoriaService,
    private readonly prisma: PrismaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const method: string = request.method?.toUpperCase();
    const accionMetodo = METHOD_ACTION[method];

    // Solo auditar mutaciones
    if (!accionMetodo) return next.handle();

    const ruta = rutaRelativa(request.url ?? '');
    const regla: Regla = REGLAS.find((r) => r.patron.test(ruta)) ?? { patron: /./, modulo: 'Sistema' };
    if (regla.omitir) return next.handle();

    const user = request.user;
    // Si no hay usuario autenticado (ruta pública), no auditar
    if (!user) return next.handle();

    const accion = regla.accion ?? accionMetodo;
    const id = idDeRuta(ruta);
    const leerAntes = !!regla.modelo && !!id && method !== 'POST';

    const antes = Promise.all([
      leerAntes ? this.auditoriaService.leer(regla.modelo!, id!) : null,
      regla.relacion && id ? regla.relacion.cargar(this.prisma, id) : null,
    ]);

    return from(antes).pipe(
      switchMap(([registroAntes, relacionAntes]) =>
        next.handle().pipe(
          tap({
            next: (responseData) =>
              // Asíncrono: no retrasa la respuesta
              this.registrar({
                request, regla, accion, id, responseData, registroAntes, relacionAntes,
              }).catch((e) =>
                // No rompe la respuesta, pero tampoco pasa desapercibido
                this.logger.error(`No se auditó ${method} ${ruta} de ${user.username}: ${e.message}`),
              ),
          }),
        ),
      ),
    );
  }

  private async registrar(ctx: {
    request: any;
    regla: Regla;
    accion: AccionAuditoria;
    id?: number;
    responseData: any;
    registroAntes: Record<string, any> | null;
    relacionAntes: string[] | null;
  }) {
    const { request, regla, accion, id, responseData, registroAntes, relacionAntes } = ctx;
    const user = request.user;
    const svc = this.auditoriaService;
    const data = responseData?.data ?? responseData;

    const detalles: Record<string, any> = {
      ruta: `${request.method} ${rutaRelativa(request.url ?? '')}`,
      ip: request.ip,
    };
    if (id) detalles.id = id;

    if (regla.relacion && id) {
      // Ej. roles de un usuario: lista completa antes y después
      const despues = await regla.relacion.cargar(this.prisma, id);
      detalles.cambios = { [regla.relacion.campo]: { antes: relacionAntes ?? [], despues } };
    } else if (registroAntes && accion === 'ELIMINAR') {
      detalles.eliminado = await svc.resumen(registroAntes);
    } else if (registroAntes) {
      const registroDespues = await svc.leer(regla.modelo!, id!);
      // Si no se puede releer (borrado lógico raro), se compara contra lo enviado
      detalles.cambios = await svc.diferencias(
        registroAntes,
        registroDespues ?? { ...registroAntes, ...svc.sinSensibles(request.body ?? {}) },
      );
    } else if (request.body && typeof request.body === 'object') {
      // Creaciones y acciones sin registro previo: lo enviado, con FKs legibles
      const enviado = svc.sinSensibles(request.body);
      if (Object.keys(enviado).length) detalles.datos = await svc.resumen(enviado);
    }

    if (regla.detalle && data) Object.assign(detalles, regla.detalle(data));

    // Una edición que no cambió nada no se registra
    if (detalles.cambios && Object.keys(detalles.cambios).length === 0) return;

    const afectado =
      (regla.modelo && registroAntes && svc.etiqueta(regla.modelo, registroAntes)) ||
      data?.codigoIncidencia ||
      data?.username ||
      data?.nombre ||
      data?.descripcion ||
      request.body?.dni ||
      (data?.id ? `ID ${data.id}` : id ? `ID ${id}` : '-');

    await svc.registrar({
      modulo: regla.modulo,
      accion,
      usuarioAfectado: String(afectado),
      realizadoPor: user.username ?? String(user.id),
      realizadoPorId: user.id ? Number(user.id) : undefined,
      detalles,
    });
  }
}
