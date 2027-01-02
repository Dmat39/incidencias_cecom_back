import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

const MAX_CONEXIONES = 15;

/**
 * Prisma abre dos conexiones por núcleo: en un servidor grande, varios backends juntos agotan las 100
 * de PostgreSQL y empiezan a fallar pedidos. Se puede cambiar con ?connection_limit= en DATABASE_URL.
 */
const conTope = (url = '') => (!url || url.includes('connection_limit=') ? url : `${url}${url.includes('?') ? '&' : '?'}connection_limit=${MAX_CONEXIONES}`);

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    const url = conTope(process.env.DATABASE_URL);
    super(url ? { datasourceUrl: url } : undefined);
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
