export const MODULOS = [
  'dashboard',
  'incidencias',
  'alertas',
  'mapa',
  // Sin pantalla: solo protege la API antigua de serenos
  'serenos',
  'usuarios',
  'catalogos',
  'reportes',
  'metricas',
  'auditoria',
] as const;

export type Modulo = (typeof MODULOS)[number];

export const ROLE_PERMISSIONS: Record<string, Modulo[]> = {
  admin:      ['dashboard', 'incidencias', 'alertas', 'mapa', 'usuarios', 'catalogos', 'reportes', 'metricas', 'auditoria'],
  supervisor: ['dashboard', 'incidencias', 'alertas', 'mapa', 'usuarios', 'catalogos', 'reportes', 'metricas'],
  operador:   ['dashboard', 'incidencias', 'alertas', 'mapa'],
  validador:  ['dashboard', 'incidencias', 'alertas', 'mapa'],
};

export function getModulosForRoles(roles: string[]): Modulo[] {
  const set = new Set<Modulo>();
  for (const role of roles) {
    for (const modulo of ROLE_PERMISSIONS[role] ?? []) {
      set.add(modulo);
    }
  }
  return Array.from(set);
}
