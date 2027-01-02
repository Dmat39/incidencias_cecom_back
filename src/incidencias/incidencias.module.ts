import { Module } from '@nestjs/common';
import { IncidenciasController } from './incidencias.controller';
import { BuscarIncidenciasController } from './buscar-incidencias.controller';
import { IncidenciasService } from './incidencias.service';
import { IncidenciasGateway } from './incidencias.gateway';
import { AuthModule } from '../auth/auth.module';
import { JwtModule } from '@nestjs/jwt';
import { EvidenciasModule } from '../evidencias/evidencias.module';

@Module({
  imports: [EvidenciasModule, AuthModule, JwtModule.register({})],
  controllers: [IncidenciasController, BuscarIncidenciasController],
  providers: [IncidenciasService, IncidenciasGateway],
  exports: [IncidenciasService, IncidenciasGateway],
})
export class IncidenciasModule {}
