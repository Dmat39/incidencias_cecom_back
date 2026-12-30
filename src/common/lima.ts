/** Perú no cambia la hora: siempre UTC-5. Restarla cuesta mucho menos que convertir la zona en cada fila. */
const DESFASE_MS = 5 * 60 * 60_000;

/** Fecha y hora de Lima: 'AAAA-MM-DD HH:mm:ss' */
export const enLima = (fecha: Date) => new Date(fecha.getTime() - DESFASE_MS).toISOString().slice(0, 19).replace('T', ' ');
