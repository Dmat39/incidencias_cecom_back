/** Lo que llega de la app. El botón SOS se elige aparte de las demás emergencias. */
export const CATEGORIAS = ['sos', 'emergencia', 'incidente', 'otros'] as const;
export type CategoriaAviso = (typeof CATEGORIAS)[number];

/** Quién lo envía: un vecino, un área (por su código) o personal de un área sin sistema. */
export const VECINOS = 'VECINOS';
export const OTRAS_AREAS = 'OTRAS';

export const ACCIONES_VALIDACION = ['validar', 'descartar', 'derivar'] as const;
export const ACCIONES_REGISTRO = ['editar', 'eliminar'] as const;
export const ACCIONES = [...ACCIONES_VALIDACION, ...ACCIONES_REGISTRO] as const;
export type Accion = (typeof ACCIONES)[number];

/** Lo que recibe un rol en Validación general. Una lista vacía no limita. */
export interface Ambito {
  /** De qué rol viene; null = sin límites (administrador) */
  rolId: number | null;
  jurisdicciones: number[];
  categorias: string[];
  origenes: string[];
}
export const TODO: Ambito = { rolId: null, jurisdicciones: [], categorias: [], origenes: [] };

/** Dónde ocurrió: id de la jurisdicción, null si no trae ubicación, undefined si no se pudo averiguar. */
export type Lugar = number | null | undefined;

export interface Aviso {
  categoria: string;
  /** Código del área responsable: la que lo envió o a la que se derivó */
  origen: string;
  lugar: Lugar;
  /** Se derivó a este rol: le llega a él y a nadie más */
  rolId?: number | null;
}

const permite = <T>(lista: T[], valor: T) => !lista.length || lista.includes(valor);

/**
 * Basta con que uno de sus roles lo cubra por completo. Si no se pudo averiguar dónde fue no se
 * limita por lugar: es preferible un aviso de más que un SOS que nadie vea.
 */
export const alcanza = (ambitos: Ambito[], { categoria, origen, lugar, rolId }: Aviso) =>
  ambitos.some((a) => rolId
    ? a.rolId === null || a.rolId === rolId
    : permite(a.categorias, categoria) && permite(a.origenes, origen)
    && (lugar === undefined || (lugar === null ? !a.jurisdicciones.length : permite(a.jurisdicciones, lugar))));

/** Si todo lo que recibe `b` ya lo recibe alguno de estos: nadie entrega más de lo que tiene. */
export const contiene = (ambitos: Ambito[], b: Ambito) =>
  ambitos.some((a) => (['jurisdicciones', 'categorias', 'origenes'] as const).every(
    (k) => !a[k].length || (b[k].length > 0 && (b[k] as unknown[]).every((v) => (a[k] as unknown[]).includes(v)))));

interface RolConPermisos {
  id: number;
  nombre: string;
  categorias: string[];
  origenes: string[];
  acciones: string[];
  permisos: { permiso: { nombre: string } }[];
  jurisdicciones: { jurisdiccionId: number }[];
}

/** Qué puede hacer y qué recibe la suma de roles de una persona. El administrador, todo. */
export function permisosDe(roles: RolConPermisos[]) {
  if (roles.some((r) => r.nombre === 'admin')) return { acciones: [...ACCIONES] as string[], ambitos: [TODO], origenes: [] };
  const tiene = (r: RolConPermisos, modulo: string) => r.permisos.some((p) => p.permiso.nombre === modulo);
  // Una acción solo cuenta si ese mismo rol abre la pantalla donde se usa
  const acciones = roles.flatMap((r) => [
    ...(tiene(r, 'alertas') ? ACCIONES_VALIDACION : []),
    ...(tiene(r, 'incidencias') ? ACCIONES_REGISTRO : []),
  ].filter((a) => r.acciones.includes(a)));
  const validadores = roles.filter((r) => tiene(r, 'alertas'));
  return {
    acciones: [...new Set<string>(acciones)],
    ambitos: validadores.map((r): Ambito => ({
      rolId: r.id,
      jurisdicciones: r.jurisdicciones.map((j) => j.jurisdiccionId), categorias: r.categorias, origenes: r.origenes,
    })),
    origenes: [...new Set(validadores.flatMap((r) => r.origenes))],
  };
}
