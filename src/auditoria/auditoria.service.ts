import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CAMPOS_IGNORADOS,
  CAMPOS_SENSIBLES,
  FK_LEGIBLES,
  ModeloAuditado,
} from './auditoria.reglas';

export type AccionAuditoria =
  | 'CREAR'
  | 'EDITAR'
  | 'ELIMINAR'
  | 'CAMBIAR_ESTADO'
  | 'ASIGNAR'
  | 'LOGIN'
  | 'LOGIN_FALLIDO'
  | 'LOGOUT'
  | 'INGRESO_SVI'
  | 'EXPORTAR'
  | 'BLOQUEAR'
  | 'DESBLOQUEAR'
  | 'RESTABLECER_CLAVE'
  | 'CERRAR_SESION'
  | 'QUITAR_ACCESO'
  | 'PEDIR_CORREO'
  | 'APROBAR_CORREO'
  | 'RECHAZAR_CORREO'
  | 'GENERAR_CODIGO'
  | 'DERIVAR'
  | 'CORREGIR_TEXTO'
  | 'ABRIR_CASO'
  | 'SINCRONIZAR'
  // Validación en el SVI
  | 'SELECCIONAR'
  | 'CANCELAR'
  | 'LIBERAR_DESCONEXION'
  | 'LIBERAR_REINICIO'
  | 'APROBAR'
  | 'ERROR_APROBAR'
  | 'RECHAZAR';

export interface Cambio {
  antes: unknown;
  despues: unknown;
}

@Injectable()
export class AuditoriaService {
  private readonly logger = new Logger(AuditoriaService.name);

  constructor(private prisma: PrismaService) {}

  async registrar(params: {
    modulo: string;
    accion: AccionAuditoria;
    usuarioAfectadoId?: number;
    usuarioAfectado: string;
    realizadoPorId?: number;
    realizadoPor: string;
    detalles?: Record<string, any>;
  }) {
    return this.prisma.auditoriaUsuario.create({
      data: { ...params, detalles: params.detalles as Prisma.InputJsonValue },
    });
  }

  /** Igual que registrar, pero un fallo solo queda en el log. */
  registrarSinFallar(params: Parameters<AuditoriaService['registrar']>[0]) {
    this.registrar(params).catch((e) =>
      this.logger.error(`No se registró ${params.accion} en ${params.modulo}: ${e.message}`),
    );
  }

  async findAll(
    page = 1,
    limit = 20,
    modulo?: string,
    search?: string,
    accion?: string,
    desde?: string,
    hasta?: string,
  ) {
    const skip = (page - 1) * limit;

    const conditions: any[] = [];
    if (modulo) conditions.push({ modulo: { contains: modulo, mode: 'insensitive' } });
    if (accion) conditions.push({ accion });
    if (search) {
      conditions.push({
        OR: [
          { usuarioAfectado: { contains: search, mode: 'insensitive' } },
          { realizadoPor:    { contains: search, mode: 'insensitive' } },
        ],
      });
    }
    // Días en hora Lima (UTC-5, sin horario de verano)
    if (desde) conditions.push({ createdAt: { gte: new Date(`${desde}T00:00:00-05:00`) } });
    if (hasta) conditions.push({ createdAt: { lte: new Date(`${hasta}T23:59:59.999-05:00`) } });

    const where = conditions.length ? { AND: conditions } : {};

    const [data, total] = await Promise.all([
      this.prisma.auditoriaUsuario.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.auditoriaUsuario.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /** Registro tal como está en la BD (para comparar antes y después). */
  async leer(modelo: ModeloAuditado, id: number): Promise<Record<string, any> | null> {
    try {
      return await (this.prisma as any)[modelo.modelo].findUnique({ where: { id } });
    } catch {
      return null;
    }
  }

  etiqueta(modelo: ModeloAuditado, registro: Record<string, any> | null) {
    if (!registro) return null;
    for (const campo of modelo.etiqueta) if (registro[campo]) return String(registro[campo]);
    return `ID ${registro.id}`;
  }

  /** Campos que cambiaron entre dos versiones del registro, con nombres legibles. */
  async diferencias(antes: Record<string, any>, despues: Record<string, any>) {
    const cambios: Record<string, Cambio> = {};
    for (const campo of new Set([...Object.keys(antes), ...Object.keys(despues)])) {
      if (CAMPOS_IGNORADOS.has(campo)) continue;
      const a = this.normalizar(antes[campo]);
      const d = this.normalizar(despues[campo]);
      if (JSON.stringify(a) !== JSON.stringify(d)) cambios[campo] = { antes: a, despues: d };
    }
    return this.legibles(cambios);
  }

  /** Reemplaza ids de llaves foráneas por su nombre: "tipoCasoId: 3" → "Robo". */
  async legibles(cambios: Record<string, Cambio>) {
    for (const [campo, cambio] of Object.entries(cambios)) {
      const fk = FK_LEGIBLES[campo];
      if (!fk) continue;
      const [a, d] = await Promise.all(
        [cambio.antes, cambio.despues].map(async (v) =>
          // Si el id ya no existe se deja el número, no un vacío
          typeof v === 'number' ? (this.etiqueta(fk, await this.leer(fk, v)) ?? v) : v,
        ),
      );
      cambios[campo] = { antes: a, despues: d };
    }
    return cambios;
  }

  /** Datos de un registro sin campos sensibles ni técnicos, con FKs legibles. */
  async resumen(registro: Record<string, any> | null) {
    if (!registro) return null;
    const vacio = Object.fromEntries(Object.keys(registro).map((k) => [k, null]));
    const cambios = await this.diferencias(vacio, registro);
    return Object.fromEntries(Object.entries(cambios).map(([k, c]) => [k, c.despues]));
  }

  sinSensibles(body: Record<string, any>) {
    return Object.fromEntries(Object.entries(body).filter(([k]) => !CAMPOS_SENSIBLES.has(k)));
  }

  private normalizar(v: unknown) {
    if (v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    // Decimal de Prisma (latitud/longitud)
    if (v && typeof v === 'object' && 'toNumber' in v) return (v as any).toNumber();
    return v;
  }
}
