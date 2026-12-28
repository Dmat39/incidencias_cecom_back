const vigencia = (minutos: number) => (minutos >= 120 ? `${Math.floor(minutos / 60)} horas` : `${minutos} minutos`);

export const escapar = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export const plantilla = (contenido: string, aviso: string, titulo = 'SJL Municipal') => `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1f2937;line-height:1.5">
<h2 style="color:#15803d;margin:0 0 16px">${titulo}</h2>
${contenido}
<p style="font-size:13px;color:#6b7280">${aviso}</p></div>`;

/** `codigo` son solo letras y números, y `nombres` viene de Gestionate: se escapa por si acaso. */
export function correoDeCodigo(nombres: string, codigo: string, minutos: number) {
  const pasos = 'En la app SJL Municipal escribe este código y crea tu contraseña. Tu cuenta quedará vinculada a ese celular.';
  const aviso = 'No compartas este código: la municipalidad nunca te lo pedirá. Si no lo solicitaste, ignora este correo; tu cuenta sigue igual.';
  return {
    asunto: 'Tu código para la app SJL Municipal',
    texto: `Hola, ${nombres}:\n\nTu código es ${codigo}\n\n${pasos}\nVence en ${vigencia(minutos)} y sirve una sola vez.\n\n${aviso}`,
    html: plantilla(`<p>Hola, ${escapar(nombres)}:</p>
<p>${pasos}</p>
<p style="background:#f0f7f2;border-radius:12px;padding:18px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:4px">${codigo}</p>
<p>Vence en ${vigencia(minutos)} y sirve una sola vez.</p>`, aviso),
  };
}

/** Va al correo anterior: si no fue él quien lo pidió, se entera. */
export function correoDeCambio(nombres: string, nuevo: string) {
  const texto = `Desde ahora los códigos de tu cuenta en la app SJL Municipal llegarán a ${nuevo}.`;
  const aviso = 'Si no pediste este cambio, comunícate de inmediato con la central.';
  return {
    asunto: 'Cambió el correo de tu cuenta SJL Municipal',
    texto: `Hola, ${nombres}:\n\n${texto}\n\n${aviso}`,
    html: plantilla(`<p>Hola, ${escapar(nombres)}:</p>\n<p>${escapar(texto)}</p>`, aviso),
  };
}

/** Confirma que el correo es suyo antes de crear su cuenta en Alerta SJL. */
export function correoDeVecino(nombres: string, codigo: string, minutos: number) {
  const aviso = 'No compartas este código. Si no fuiste tú, ignora este correo: no se creará ninguna cuenta.';
  return {
    asunto: 'Tu código para Alerta SJL',
    texto: `Hola, ${nombres}:\n\nTu código es ${codigo}\n\nEscríbelo en la app Alerta SJL para terminar tu registro.\nVence en ${vigencia(minutos)}.\n\n${aviso}`,
    html: plantilla(`<p>Hola, ${escapar(nombres)}:</p>
<p>Escribe este código en la app para terminar tu registro.</p>
<p style="background:#f0f7f2;border-radius:12px;padding:18px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:4px">${escapar(codigo)}</p>
<p>Vence en ${vigencia(minutos)}.</p>`, aviso, 'Alerta SJL'),
  };
}
