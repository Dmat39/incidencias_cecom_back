const CONOCIDOS = ['gmail', 'hotmail', 'outlook', 'yahoo'];
/** Existen de verdad aunque se parezcan a los de arriba. */
const PARECIDOS = ['mail', 'ymail', 'email'];

function distancia(a: string, b: string) {
  let fila = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const nueva = [i];
    for (let j = 1; j <= b.length; j++) {
      nueva[j] = Math.min(fila[j] + 1, nueva[j - 1] + 1, fila[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    fila = nueva;
  }
  return fila[b.length];
}

/** gamil.com, gmai.com, hotmail.con…: hay quien registra esos dominios para recibir correo ajeno. */
function malEscrito(dominio: string) {
  const [nombre, ...resto] = dominio.split('.');
  const fin = resto.join('.');
  if (/^(con|cm|cmo|vom|comm|coom|xom|om)$/.test(fin) || (nombre === 'gmail' && fin !== 'com')) return true;
  if ([...CONOCIDOS, ...PARECIDOS].includes(nombre)) return false;
  return /^g[mail]{2,5}$/.test(nombre) || CONOCIDOS.some((c) => distancia(nombre, c) <= 2);
}

/** Dirección lista para usar, o null si está vacía o mal escrita. */
export function correoValido(correo: string | null | undefined): string | null {
  const c = correo?.trim().toLowerCase() ?? '';
  return /^[^\s@<>",;]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(c) && !malEscrito(c.split('@')[1]) ? c : null;
}

/**
 * jua•••••45@gmail.com: el dueño lo reconoce y nadie más lo adivina.
 * Siempre los mismos puntos, para no revelar el largo; si es corto, muestra menos letras.
 */
export function ocultarCorreo(correo: string) {
  const [nombre, dominio] = correo.split('@');
  const [inicio, fin] = nombre.length >= 8 ? [3, 2] : nombre.length >= 5 ? [2, 1] : [1, 0];
  return `${nombre.slice(0, inicio)}•••••${nombre.slice(nombre.length - fin)}@${dominio}`;
}
