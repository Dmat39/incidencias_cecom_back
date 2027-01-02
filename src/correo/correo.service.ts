import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';

export interface Adjunto { filename: string; content: Buffer; contentType: string }
export interface Mensaje { para: string; asunto: string; texto: string; html: string; adjuntos?: Adjunto[] }

/**
 * Envío de correos con la cuenta de CORREO_USUARIO. Con CORREO_PRUEBA todo llega a esa
 * dirección; vacía, a cada destinatario. Fuera de producción la línea debe existir, aunque sea
 * vacía, para no escribirle a nadie por no haberla configurado.
 */
@Injectable()
export class CorreoService {
  private readonly logger = new Logger(CorreoService.name);
  private transporte?: Transporter;

  constructor(private readonly config: ConfigService) {}

  get destinoPrueba() {
    return this.config.get<string>('CORREO_PRUEBA')?.trim() || null;
  }

  /** Devuelve la dirección a la que salió realmente. */
  async enviar({ para, asunto, texto, html, adjuntos }: Mensaje): Promise<string> {
    const usuario = this.config.get<string>('CORREO_USUARIO')?.trim();
    // Google muestra la clave en grupos de 4 separados por espacios
    const clave = this.config.get<string>('CORREO_CLAVE')?.replace(/\s/g, '');
    const prueba = this.destinoPrueba;
    if (!usuario || !clave || (this.config.get('CORREO_PRUEBA') === undefined && this.config.get('NODE_ENV') !== 'production')) {
      this.logger.error('Falta configurar CORREO_USUARIO y CORREO_CLAVE (y la línea CORREO_PRUEBA fuera de producción)');
      throw new ServiceUnavailableException('El envío por correo todavía no está disponible');
    }
    const puerto = Number(this.config.get('CORREO_PUERTO')) || 465;
    this.transporte ??= createTransport({
      host: this.config.get<string>('CORREO_HOST') || 'smtp.gmail.com',
      port: puerto,
      secure: puerto === 465,
      requireTLS: puerto !== 465,
      auth: { user: usuario, pass: clave },
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 12_000,
    });
    const destino = prueba ?? para;
    try {
      await this.transporte.sendMail({
        from: { name: 'Municipalidad de San Juan de Lurigancho', address: usuario },
        to: destino, subject: prueba ? `[PRUEBA] ${asunto}` : asunto, text: texto, html, attachments: adjuntos,
      });
    } catch (e: any) {
      this.logger.error(`No se pudo enviar el correo (${e.code ?? 'error'}): ${e.response ?? e.message}`);
      throw new ServiceUnavailableException('No se pudo enviar el correo. Intenta de nuevo en unos minutos');
    }
    return destino;
  }
}
