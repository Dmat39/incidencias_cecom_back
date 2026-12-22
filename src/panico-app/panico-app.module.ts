import { Module } from '@nestjs/common';
import { PanicoAppController } from './panico-app.controller';
import { PanicoAppService } from './panico-app.service';
import { ReportesAppController } from './reportes-app.controller';
import { ReportesAppService } from './reportes-app.service';
import { IncidenciasModule } from '../incidencias/incidencias.module';

@Module({
  imports: [IncidenciasModule],
  controllers: [PanicoAppController, ReportesAppController],
  providers: [PanicoAppService, ReportesAppService],
})
export class PanicoAppModule {}
