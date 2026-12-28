import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import axios from 'axios';
import { PanicoAppService } from './panico-app.service';
import { ReportesAppService, type ReporteRemoto } from './reportes-app.service';

const CADA_MS = Number(process.env.PANICO_VIGIA_MS ?? 10_000);
/** Al arrancar no se repite lo antiguo: cada pantalla recupera sola lo pendiente al conectarse */
const AL_ARRANCAR_MS = 10 * 60_000;
const ULTIMOS = 50;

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

  constructor(private readonly panico: PanicoAppService, private readonly reportes: ReportesAppService) {}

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

  private async ultimos<T>(ruta: string): Promise<T[]> {
    const { url, headers } = this.panico.getPanicoBackendConfig();
    return (await axios.get(`${url}/api/${ruta}`, { headers, params: { page: 1, limit: ULTIMOS }, timeout: 8000 })).data?.data ?? [];
  }

  private async revisar() {
    const [alertas, reportes] = await Promise.all([
      this.ultimos<{ id: number; estado: string; createdAt: string; lat: number; lng: number }>('alerts'),
      this.ultimos<ReporteRemoto>('reportes'),
    ]);
    const falta = (clave: string, x: { estado: string; createdAt: string }) => {
      if (this.panico.avisados.has(clave)) return false;
      const antiguo = this.primera && Date.now() - new Date(x.createdAt).getTime() > AL_ARRANCAR_MS;
      if (antiguo) this.panico.avisados.add(clave);
      return !antiguo && ['RECIBIDA', 'RECIBIDO'].includes(x.estado);
    };
    const [sos, otros] = [alertas.filter((a) => falta(`sos-${a.id}`, a)), reportes.filter((r) => falta(`reporte-${r.id}`, r))];
    this.primera = false;
    for (const a of sos) await this.panico.procesarWebhookNuevaAlerta(a.id, a);
    for (const r of otros) await this.reportes.avisarNuevo(r.id, r.categoria, (r.esPersonal && r.area) || undefined, r);
    if (sos.length + otros.length) this.logger.warn(`Se avisó de ${sos.length + otros.length} caso(s) que la app no había notificado`);
  }
}
