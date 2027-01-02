export const ESTADO_ACTIVO = 'ACTIVO';
/** Ya no viene en Gestionate (lo eliminaron allá). */
export const ESTADO_RETIRADO = 'RETIRADO';

export const AREA = { SERENAZGO: 1, FISCALIZACION: 2, TRANSPORTE: 3 } as const;

/** Lo que devuelve GET /empleado/cecom de Gestionate. */
export interface EmpleadoGestionate {
  id: string;
  dni: string | null;
  nombres: string;
  apellidos: string;
  celular: string | null;
  /** Falta si Gestionate todavía no se actualizó */
  correo?: string | null;
  estado: string;
  turno: string | null;
  cargo: string;
  subgerencia: string;
  jurisdiccion: string | null;
}

export const conCorreo = (correo: string | null) => !!correo?.includes('@');

const normalizar = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

/** Área de CECOM según la subgerencia. null = trabaja en un área sin incidencias propias. */
export function areaDeSubgerencia(subgerencia: string): number | null {
  const s = normalizar(subgerencia);
  if (s.includes('SERENAZGO')) return AREA.SERENAZGO;
  if (s.includes('FISCALIZACION')) return AREA.FISCALIZACION;
  if (s.includes('TRANSPORTE') || s.includes('MOVILIDAD URBANA')) return AREA.TRANSPORTE;
  return null;
}

/**
 * Deja una fila por DNI. Descarta los que no sirven para identificar a nadie
 * (vacíos o de relleno como 99999999) y, si se repite, prefiere el registro activo.
 */
export function unicosPorDni(empleados: EmpleadoGestionate[]) {
  const porDni = new Map<string, EmpleadoGestionate & { dni: string }>();
  for (const e of empleados) {
    const dni = e.dni?.trim();
    if (!dni || !/^[A-Za-z0-9]{8,12}$/.test(dni) || /^(.)\1+$/.test(dni)) continue;
    if (porDni.get(dni)?.estado === ESTADO_ACTIVO && e.estado !== ESTADO_ACTIVO) continue;
    porDni.set(dni, { ...e, dni });
  }
  return [...porDni.values()];
}

/** Única cuenta que entra sin estar en Gestionate: acceso de emergencia. */
const CUENTA_EMERGENCIA = 'admin';

/** Por qué la cuenta no puede entrar según Gestionate; null si puede. Entran sin estar allí las autoridades y las personas nuevas por vincular. */
export function bloqueoGestionate(usuario: {
  username: string | null; cargoAutoridad: string | null; dniPendiente: string | null; personal: { estado: string } | null;
}) {
  if (!usuario.personal) {
    return usuario.username === CUENTA_EMERGENCIA || usuario.cargoAutoridad || usuario.dniPendiente ? null : {
      motivo: 'Cuenta sin vincular con Gestionate',
      mensaje: 'Tu cuenta no está vinculada con Gestionate. Pide a un administrador que registre tu DNI.',
    };
  }
  return usuario.personal.estado === ESTADO_ACTIVO ? null : {
    motivo: `No activo en Gestionate (${usuario.personal.estado})`,
    mensaje: 'No figuras como personal activo en Gestionate. Comunícate con Recursos Humanos.',
  };
}
