import { Module } from '@nestjs/common';
import { PanicoAppController } from './panico-app.controller';
import { CorreosPersonalController } from './correos-personal.controller';
import { CorreosPersonalService } from './correos-personal.service';
import { PanicoAppService } from './panico-app.service';
import { CasosController } from './casos.controller';
import { DerivacionesService } from './derivaciones.service';
import { ReportesAppController } from './reportes-app.controller';
import { ReportesAppService } from './reportes-app.service';
import { IndiceCasosService } from './indice-casos.service';
import { HistorialAppService } from './historial-app.service';
import { TurnosService } from './turnos.service';
import { VigiaService } from './vigia.service';
import { AuditoriaModule } from '../auditoria/auditoria.module';
import { CorreoModule } from '../correo/correo.module';
import { GestionateModule } from '../gestionate/gestionate.module';
import { IncidenciasModule } from '../incidencias/incidencias.module';

@Module({
  imports: [AuditoriaModule, IncidenciasModule, GestionateModule, CorreoModule],
  controllers: [CorreosPersonalController, PanicoAppController, ReportesAppController, CasosController],
  providers: [PanicoAppService, CorreosPersonalService, ReportesAppService, IndiceCasosService, HistorialAppService, TurnosService, DerivacionesService, VigiaService],
})
export class PanicoAppModule {}
