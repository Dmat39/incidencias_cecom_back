import { escapar, plantilla } from './correo-codigo';

export interface Caso {
  titulo: string;
  descripcion: string;
  direccion: string;
  lat: number;
  lng: number;
  fecha: string;
  codigo: string | null;
  /** Solo si quien deriva decidió compartirlo */
  contacto: { nombre: string; telefono: string } | null;
}

const lineas = (c: Caso, motivo: string): [string, string][] => [
  ...(c.codigo ? [['Código', c.codigo] as [string, string]] : []),
  ['Caso', c.titulo],
  ['Qué pasó', c.descripcion || 'Sin descripción'],
  ['Cuándo', new Date(c.fecha).toLocaleString('es-PE', { timeZone: 'America/Lima', dateStyle: 'short', timeStyle: 'short' })],
  ['Dónde', c.direccion],
  ['Mapa', `https://www.google.com/maps?q=${c.lat},${c.lng}`],
  ...(c.contacto ? [['Contacto', `${c.contacto.nombre} · ${c.contacto.telefono}`] as [string, string]] : []),
  ['Motivo de la derivación', motivo],
];

export const textoDeCaso = (c: Caso, motivo: string) =>
  `Municipalidad de San Juan de Lurigancho\nCaso derivado para su atención\n\n${lineas(c, motivo).map(([k, v]) => `${k}: ${v}`).join('\n')}`;

export function correoDeCaso(c: Caso, motivo: string, sinAdjuntar: number) {
  const aviso = [
    'Este caso fue derivado por la central de la Municipalidad de San Juan de Lurigancho.',
    sinAdjuntar ? `${sinAdjuntar} archivo(s) no se adjuntaron por su tamaño: solicítelos a la central.` : '',
  ].filter(Boolean).join(' ');
  return {
    asunto: `Caso derivado: ${c.titulo}${c.codigo ? ` (${c.codigo})` : ''}`.replace(/\s+/g, ' ').slice(0, 150),
    texto: `${textoDeCaso(c, motivo)}\n\n${aviso}`,
    html: plantilla(`<p><strong>Caso derivado para su atención</strong></p>
<table style="border-collapse:collapse;width:100%">${lineas(c, motivo).map(([k, v]) => `
<tr><td style="padding:6px 10px 6px 0;color:#6b7280;vertical-align:top;white-space:nowrap">${k}</td><td style="padding:6px 0">${
  k === 'Mapa' ? `<a href="${escapar(v)}">Ver ubicación</a>` : escapar(v)}</td></tr>`).join('')}
</table>`, aviso, 'Central de San Juan de Lurigancho'),
  };
}
