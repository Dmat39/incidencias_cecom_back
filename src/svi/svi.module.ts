import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { SviService } from './svi.service';
import { SviController } from './svi.controller';
import { SviEventosController } from './svi-eventos.controller';
import { IncidenciasModule } from '../incidencias/incidencias.module';
import { AuditoriaModule } from '../auditoria/auditoria.module';

@Module({
  imports: [
    // Firma con el secreto del svi-backend, no con el de CECOM: el token
    // que sale de aquí solo lo valida el SVI.
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('SVI_JWT_SECRET'),
        signOptions: { expiresIn: config.get('SVI_JWT_EXPIRES_IN') ?? '8h' },
      }),
      inject: [ConfigService],
    }),
    IncidenciasModule,
    AuditoriaModule,
  ],
  providers: [SviService],
  controllers: [SviController, SviEventosController],
})
export class SviModule {}
