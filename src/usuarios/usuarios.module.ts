import { Module } from '@nestjs/common';
import { UsuariosController } from './usuarios.controller';
import { UsuariosService } from './usuarios.service';
import { IncidenciasModule } from '../incidencias/incidencias.module';
import { GestionateModule } from '../gestionate/gestionate.module';

@Module({
  imports: [GestionateModule, IncidenciasModule],
  controllers: [UsuariosController],
  providers: [UsuariosService],
  exports: [UsuariosService],
})
export class UsuariosModule {}
