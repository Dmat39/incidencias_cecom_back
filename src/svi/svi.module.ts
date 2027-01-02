import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { SviService } from './svi.service';
import { SviEventosController } from './svi-eventos.controller';
import { IncidenciasModule } from '../incidencias/incidencias.module';
import { AuditoriaModule } from '../auditoria/auditoria.module';

@Module({
  imports: [
    // El SVI ya no se usa desde CECOM. Solo se reciben sus avisos mientras quede
    // personal de campo reportando con ISA; verifica con el secreto del svi-backend.
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('SVI_JWT_SECRET'),
      }),
      inject: [ConfigService],
    }),
    IncidenciasModule,
    AuditoriaModule,
  ],
  providers: [SviService],
  controllers: [SviEventosController],
})
export class SviModule {}
