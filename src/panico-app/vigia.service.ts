import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { claveCaso, IndiceCasosService } from './indice-casos.service';
import { PanicoAppService } from './panico-app.service';
import { ReportesAppService } from './reportes-app.service';

const CADA_MS = Number(process.env.PANICO_VIGIA_MS ?? 10_000);
/** Al arrancar no se repite lo antiguo: cada pantalla recupera sola lo pendiente al conectarse */
const AL_ARRANCAR_MS = 10 * 60_000;

/**
 * La app avisa una sola vez de cada caso. Si ese aviso se pierde (reinicio, red), aquí se
 * detecta en segundos y la alarma suena igual.
 */
@Injectable()
export class VigiaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VigiaService.name);
  private reloj?: NodeJS.Timeout;
  private primera = true;
  private conFalla = false;

  constructor(
    private readonly indice: IndiceCasosService, private readonly panico: PanicoAppService, private readonly reportes: ReportesAppService,
  ) {}

  onModuleInit() {
    const ciclo = () => this.revisar()
      .then(() => { this.conFalla = false; }, (e) => {
        if (!this.conFalla) this.logger.warn(`El backend de la app no responde: ${e.message}`);
        this.conFalla = true;
      })
      .finally(() => { this.reloj = setTimeout(ciclo, CADA_MS); });
    this.reloj = setTimeout(ciclo, CADA_MS);
  }

  onModuleDestroy() {
    clearTimeout(this.reloj);
  }

  private async revisar() {
    await this.indice.alDia();
    const { avisados } = this.panico;
    // Lo que ya se cerró no vuelve a sonar: no hace falta recordarlo
    for (const clave of avisados) if (this.indice.cerrado(clave)) avisados.delete(clave);
    const faltan = this.indice.sinCerrar().filter((c) => {
      const clave = claveCaso(c.clase, c.id);
      if (avisados.has(clave)) return false;
      const antiguo = this.primera && Date.now() - c.fecha > AL_ARRANCAR_MS;
      if (antiguo) avisados.add(clave);
      return !antiguo && !c.incidencia && ['RECIBIDA', 'RECIBIDO'].includes(c.estado);
    });
    this.primera = false;
    for (const c of faltan) {
      if (c.clase === 'sos') await this.panico.procesarWebhookNuevaAlerta(c.id, c);
      else await this.reportes.avisarNuevo(c.id, c.categoria, (c.esPersonal && c.area) || undefined, c);
    }
    if (faltan.length) this.logger.warn(`Se avisó de ${faltan.length} caso(s) que la app no había notificado`);
  }
}
