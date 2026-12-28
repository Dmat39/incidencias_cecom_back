import { HttpException } from '@nestjs/common';

const LIMPIAR_DESDE = 5000;

/**
 * Límite de intentos en memoria. Se cuenta antes de comprobar, para que no se pueda probar en paralelo.
 * Se reinicia con el proceso y vale para una sola instancia del backend.
 */
export class Intentos {
  private readonly cuentas = new Map<string, { n: number; hasta: number }>();

  constructor(private readonly maximo: number, private readonly ventanaMs: number) {}

  contar(clave: string) {
    const ahora = Date.now();
    if (this.cuentas.size > LIMPIAR_DESDE) {
      for (const [k, v] of this.cuentas) if (v.hasta <= ahora) this.cuentas.delete(k);
    }
    const actual = this.cuentas.get(clave);
    const c = actual && actual.hasta > ahora ? actual : { n: 0, hasta: ahora + this.ventanaMs };
    if (c.n >= this.maximo) {
      const minutos = Math.ceil((c.hasta - ahora) / 60_000);
      throw new HttpException(`Demasiados intentos. Espera ${minutos} minuto${minutos === 1 ? '' : 's'} y vuelve a probar.`, 429);
    }
    c.n++;
    this.cuentas.set(clave, c);
  }

  /** Un ingreso correcto no cuenta. No reinicia los fallidos, para que nadie borre los suyos con otra cuenta. */
  devolver(clave: string) {
    const c = this.cuentas.get(clave);
    if (c && c.n > 0) c.n--;
  }

  olvidar(clave: string) {
    this.cuentas.delete(clave);
  }
}
