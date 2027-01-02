import type { Ambito } from './ambito';

/** Datos de la sesión que carga JwtStrategy. */
export interface UsuarioSesion {
  id: number;
  username: string;
  roles: string[];
  modulos: string[];
  areaId: number;
  /** Su área y las que su rol valida: de ellas ve Registro general */
  areaIds: number[];
  acciones: string[];
  ambitos: Ambito[];
}

/** Filtro de Prisma para incidencias. Vacío = sin restricción de área. */
export type Alcance = { areaId?: { in: number[] } };

/** Uso interno del sistema (integraciones, no una sesión de usuario). */
export const SIN_RESTRICCION: Alcance = {};

const esAdmin = (user: Pick<UsuarioSesion, 'roles'>) => user.roles.includes('admin');

/** Incidencias que ve: el administrador, todas; el resto, las de su área y las que su rol valida. */
export const alcanceDe = (user: Pick<UsuarioSesion, 'roles' | 'areaIds'>): Alcance =>
  esAdmin(user) ? SIN_RESTRICCION : { areaId: { in: user.areaIds } };

/** Cuentas y personal que administra: validar otra área no da derecho a gestionar su gente. */
export const areaPropia = (user: Pick<UsuarioSesion, 'roles' | 'areaId'>): { areaId?: number } =>
  esAdmin(user) ? {} : { areaId: user.areaId };
