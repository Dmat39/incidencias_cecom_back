import { Module } from '@nestjs/common';
import { IncidenciasModule } from '../incidencias/incidencias.module';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';

@Module({
  imports: [IncidenciasModule],
  controllers: [RolesController],
  providers: [RolesService],
  exports: [RolesService],
})
export class RolesModule {}
