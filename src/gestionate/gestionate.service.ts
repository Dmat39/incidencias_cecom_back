import { HttpService } from '@nestjs/axios';
import {
  BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { firstValueFrom } from 'rxjs';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { PrismaService } from '../prisma/prisma.service';
import {
  areaDeSubgerencia, conCorreo, EmpleadoGestionate, ESTADO_ACTIVO, ESTADO_RETIRADO, unicosPorDni,
} from './personal';

export interface PersonalGestionate {
  id: number;
  dni: string;
  nombres: string;
  apellidos: string;
  cargo: string;
  subgerencia: string;
  areaId: number | null;
}

const SELECT_PERSONAL = {
  id: true, dni: true, nombres: true, apellidos: true, cargo: true, subgerencia: true, areaId: true,
} as const;

/** Mínimo entre consultas a Gestionate por un DNI que no está en la copia. */
const ESPERA_CONSULTA_MS = 10_000;
/** Preguntar por una persona no debe hacerla esperar: pasado esto se usa la copia. */
const TIEMPO_UNO_MS = 2500;
/** Si Gestionate no respondió, no se le vuelve a preguntar por personas durante este rato. */
const PAUSA_CAIDO_MS = 15_000;

/**
 * El personal sale solo de Gestionate. Se trabaja con una copia (tabla `personal`)
 * que se actualiza cada GESTIONATE_SYNC_MIN minutos: si Gestionate se cae, CECOM
 * sigue funcionando con los últimos datos. Lo que ve el trabajador en su app se pregunta
 * al momento con `ponerAlDia`.
 */
@Injectable()
export class GestionateService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GestionateService.name);
  private reloj?: NodeJS.Timeout;
  private ultimaConsulta = 0;
  private caidoHasta = 0;
  private enCurso?: Promise<{ total: number; activos: number }>;

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly gateway: IncidenciasGateway,
  ) {}

  onModuleInit() {
    const actualizar = () =>
      this.sincronizar().catch((e) => this.logger.warn(`Se sigue con la copia anterior del personal: ${e.message}`));
    void actualizar();
    const minutos = Number(this.config.get('GESTIONATE_SYNC_MIN')) || 5;
    this.reloj = setInterval(actualizar, minutos * 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.reloj);
  }

  /** Si ya hay una actualización en marcha, espera a esa. */
  sincronizar() {
    this.enCurso ??= this.actualizarCopia().finally(() => (this.enCurso = undefined));
    return this.enCurso;
  }

  /** Trae los datos actuales de una persona. Nunca falla: si Gestionate no responde, vale la copia. */
  async ponerAlDia(dni: string) {
    if (Date.now() < this.caidoHasta) return;
    try {
      const { data } = await firstValueFrom(
        this.http.get<{ data: EmpleadoGestionate[] }>('empleado/cecom', {
          params: { dni },
          headers: { 'x-api-key': this.config.get<string>('GESTIONATE_API_KEY') ?? '' },
          timeout: TIEMPO_UNO_MS,
        }),
      );
      const e = unicosPorDni(Array.isArray(data.data) ? data.data : []).find((x) => x.dni === dni);
      const copia = e && (await this.prisma.personal.findUnique({ where: { dni }, select: { correo: true } }));
      if (!e || !copia) return; // altas, bajas y cambios de DNI los resuelve la copia completa
      const { id, nombres, apellidos, celular, correo = null, cargo, subgerencia, jurisdiccion, turno, estado } = e;
      await this.prisma.personal.update({
        where: { dni },
        data: {
          gestionateId: id, nombres: nombres.trim(), apellidos: apellidos.trim(), celular, correo, cargo, subgerencia,
          jurisdiccion, turno, estado, areaId: areaDeSubgerencia(subgerencia),
          // El último cambio manda: si lo corrigieron en Gestionate, deja de valer el aprobado antes en CECOM
          ...(conCorreo(correo) && correo !== copia.correo && { correoActualizado: null }),
        },
      });
    } catch (e: any) {
      this.caidoHasta = Date.now() + PAUSA_CAIDO_MS;
      this.logger.warn(`Se usa la copia: no se pudo consultar a una persona en Gestionate (${e.message})`);
    }
  }

  private async actualizarCopia() {
    this.ultimaConsulta = Date.now();
    let recibidos: EmpleadoGestionate[];
    try {
      const { data } = await firstValueFrom(
        this.http.get<{ data: EmpleadoGestionate[] }>('empleado/cecom', {
          headers: { 'x-api-key': this.config.get<string>('GESTIONATE_API_KEY') ?? '' },
          timeout: 30_000,
        }),
      );
      recibidos = data.data;
    } catch (e: any) {
      throw new BadGatewayException(`Gestionate no respondió (${e.response?.status ?? e.code ?? e.message})`);
    }

    const filas = unicosPorDni(Array.isArray(recibidos) ? recibidos : []).map((e) => ({
      ...e, areaId: areaDeSubgerencia(e.subgerencia),
    }));
    const activos = filas.filter((f) => f.estado === ESTADO_ACTIVO).length;

    // Una respuesta incompleta daría de baja a todos: se descarta
    const antes = await this.prisma.personal.count({ where: { estado: ESTADO_ACTIVO } });
    if (!activos || activos < antes / 2) {
      throw new BadGatewayException(`Gestionate devolvió ${activos} activos y había ${antes}: no se aplica`);
    }

    const json = JSON.stringify(filas);
    const origen = Prisma.sql`jsonb_to_recordset(${json}::jsonb) AS n(
      "id" text, "dni" text, "nombres" text, "apellidos" text, "celular" text, "correo" text, "cargo" text,
      "subgerencia" text, "jurisdiccion" text, "turno" text, "estado" text, "areaId" int)`;
    await this.prisma.$transaction([
      // DNI corregido en Gestionate: se conserva la fila, y con ella la cuenta vinculada
      this.prisma.$executeRaw`
        UPDATE "personal" p SET "dni" = n."dni" FROM ${origen}
        WHERE p."gestionateId" = n."id" AND p."dni" <> n."dni"
          AND NOT EXISTS (SELECT 1 FROM "personal" x WHERE x."dni" = n."dni")
          AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${json}::jsonb) AS o("dni" text) WHERE o."dni" = p."dni")`,
      this.prisma.$executeRaw`
        INSERT INTO "personal" ("gestionateId", "dni", "nombres", "apellidos", "celular", "correo", "cargo",
                                "subgerencia", "jurisdiccion", "turno", "estado", "areaId", "sincronizadoEn")
        SELECT n."id", n."dni", trim(n."nombres"), trim(n."apellidos"), n."celular", n."correo", n."cargo",
               n."subgerencia", n."jurisdiccion", n."turno", n."estado", n."areaId", now()
        FROM ${origen}
        ON CONFLICT ("dni") DO UPDATE SET
          "gestionateId" = excluded."gestionateId", "nombres" = excluded."nombres",
          "apellidos" = excluded."apellidos", "celular" = excluded."celular", "correo" = excluded."correo", "cargo" = excluded."cargo",
          "subgerencia" = excluded."subgerencia", "jurisdiccion" = excluded."jurisdiccion",
          "turno" = excluded."turno", "estado" = excluded."estado", "areaId" = excluded."areaId",
          "sincronizadoEn" = excluded."sincronizadoEn",
          -- El último cambio manda, igual que en ponerAlDia
          "correoActualizado" = CASE
            WHEN excluded."correo" LIKE '%@%' AND excluded."correo" IS DISTINCT FROM "personal"."correo" THEN NULL
            ELSE "personal"."correoActualizado" END`,
      // now() es la hora de la transacción: lo que quedó atrás no vino en esta respuesta
      this.prisma.$executeRaw`
        UPDATE "personal" SET "estado" = ${ESTADO_RETIRADO} WHERE "sincronizadoEn" < now()`,
      // Cuenta por vincular cuya persona llegó como no activa: se vincula ya, para que deje de entrar
      this.prisma.$executeRaw`
        UPDATE "usuarios" u SET "dni" = p."dni", "dniPendiente" = NULL FROM "personal" p
        WHERE p."dni" = u."dniPendiente" AND p."estado" <> ${ESTADO_ACTIVO}
          AND NOT EXISTS (SELECT 1 FROM "usuarios" x WHERE x."dni" = p."dni")`,
    ]);
    this.gateway.revisarSesiones(); // a quien cesaron se le cierra ya
    this.logger.log(`Personal actualizado desde Gestionate: ${filas.length} registros, ${activos} activos`);
    return { total: filas.length, activos };
  }

  /** Solo personal activo; si no lo está, el mensaje dice por qué. */
  async buscarPorDni(dni: string): Promise<PersonalGestionate> {
    const enCopia = () =>
      this.prisma.personal.findUnique({ where: { dni }, select: { ...SELECT_PERSONAL, estado: true } });
    let p = await enCopia();
    // Recién contratado o reactivado: puede que la copia aún no lo sepa
    if (p?.estado !== ESTADO_ACTIVO && Date.now() - this.ultimaConsulta > ESPERA_CONSULTA_MS) {
      try {
        await this.sincronizar();
        p = await enCopia();
      } catch (e) {
        if (!p) throw e;
      }
    }
    if (!p) throw new NotFoundException('Ese DNI no está registrado en Gestionate');
    const { estado, ...personal } = p;
    if (estado !== ESTADO_ACTIVO) throw new BadRequestException('Esa persona no figura como activa en Gestionate');
    return personal;
  }

  buscarPorNombre(texto: string): Promise<PersonalGestionate[]> {
    return this.prisma.personal.findMany({
      where: { estado: ESTADO_ACTIVO, ...this.porTexto(texto) },
      select: SELECT_PERSONAL,
      orderBy: [{ apellidos: 'asc' }, { nombres: 'asc' }],
      take: 10,
    });
  }

  /** Cada palabra debe estar en el nombre, los apellidos o el DNI: "juan perez" encuentra a PEREZ, JUAN. */
  private porTexto(texto?: string): Prisma.PersonalWhereInput {
    const palabras = texto?.trim().split(/\s+/).filter(Boolean).slice(0, 6) ?? [];
    return {
      AND: palabras.map((p) => ({
        OR: [
          { nombres: { contains: p, mode: 'insensitive' as const } },
          { apellidos: { contains: p, mode: 'insensitive' as const } },
          { dni: { startsWith: p } },
        ],
      })),
    };
  }
}
