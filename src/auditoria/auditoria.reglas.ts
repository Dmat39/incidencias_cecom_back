import type { AccionAuditoria } from './auditoria.service';

/** Delegado de Prisma (prisma.<modelo>) y campo legible de cada registro. */
export interface ModeloAuditado {
  modelo: string;
  etiqueta: string[];
}

const M = (modelo: string, ...etiqueta: string[]): ModeloAuditado => ({
  modelo,
  etiqueta: etiqueta.length ? etiqueta : ['descripcion'],
});

/** Relación N-N que se reemplaza completa (roles de un usuario, etc.). */
export interface RelacionAuditada {
  campo: string;
  cargar: (prisma: any, id: number) => Promise<string[]>;
}

export interface Regla {
  patron: RegExp;
  modulo: string;
  accion?: AccionAuditoria;
  /** Registro que se lee antes y después para guardar qué cambió. */
  modelo?: ModeloAuditado;
  relacion?: RelacionAuditada;
  /** Detalle propio, a partir de lo que respondió la acción. */
  detalle?: (data: any) => Record<string, unknown>;
  omitir?: boolean;
}

const CATALOGOS: Record<string, ModeloAuditado> = {
  unidades:             M('unidad'),
  'tipo-casos':         M('tipoCaso'),
  'subtipo-casos':      M('subTipoCaso'),
  jurisdicciones:       M('jurisdiccion', 'nombre'),
  medios:               M('medioReporte'),
  operadores:           M('operador'),
  'estado-incidencias': M('estadoIncidencia'),
  severidades:          M('severidad'),
  'cargo-serenos':      M('cargoSereno'),
  'tipo-reportantes':   M('tipoReportante'),
  'estado-procesos':    M('estadoProceso'),
  'genero-agresor':     M('generoAgresor'),
  'genero-victima':     M('generoVictima'),
  'severidad-procesos': M('severidadProceso'),
  'areas-derivacion':   M('areaDerivacion', 'nombre'),
};

const INCIDENCIA = M('incidencia', 'codigoIncidencia');
const USUARIO = M('usuario', 'username', 'email');
const ROL = M('rol', 'nombre');
const SERENO = M('sereno', 'nombres', 'dni');

const nombres = (rows: any[], f: (r: any) => string | null | undefined) =>
  rows.map(f).filter((x): x is string => !!x).sort();

/**
 * Reglas por ruta (sin /api/v1), de la más específica a la más general.
 * La primera que coincide decide módulo y acción.
 */
export const REGLAS: Regla[] = [
  // El login se registra en AuthService (también los fallidos); el refresh
  // ocurre cada pocos minutos y no aporta.
  { patron: /^auth\/(login|refresh)$/, modulo: 'Sesión', omitir: true },
  { patron: /^auth\/logout$/, modulo: 'Sesión', accion: 'LOGOUT' },
  // Lo registra SviService con el validador como autor
  { patron: /^svi\/eventos$/, modulo: 'SVI', omitir: true },
  { patron: /^reportes\//, modulo: 'Reportes', accion: 'EXPORTAR' },

  // Abrir un caso lo toma; cerrar la ventana solo lo suelta, no cambia nada
  { patron: /^panico-app\/casos\/\w+\/\d+\/turno$/, modulo: 'Validación general', accion: 'ABRIR_CASO' },
  { patron: /^panico-app\/casos\/\w+\/\d+\/turno\//, modulo: 'Validación general', omitir: true },
  { patron: /^panico-app\/webhook\//, modulo: 'Botón de pánico', omitir: true },
  { patron: /^panico-app\/alertas\/\d+\/incidencia$/, modulo: 'Botón de pánico', accion: 'CREAR' },
  { patron: /^panico-app\/alertas\/\d+\/estado$/, modulo: 'Botón de pánico', accion: 'CAMBIAR_ESTADO' },
  { patron: /^panico-app\/reportes\/\d+\/incidencia$/, modulo: 'Reportes de la app', accion: 'CREAR' },
  { patron: /^panico-app\/reportes\/\d+\/estado$/, modulo: 'Reportes de la app', accion: 'CAMBIAR_ESTADO' },
  { patron: /^panico-app\/casos\/\w+\/\d+\/derivar$/, modulo: 'Validación general', accion: 'DERIVAR' },
  { patron: /^panico-app\/personal\/\w+\/codigo$/, modulo: 'Personal', accion: 'GENERAR_CODIGO' },
  // El pedido lo registra CorreosPersonalService: llega de la app, sin usuario de CECOM
  {
    patron: /^panico-app\/correos\/\d+\/aprobar$/, modulo: 'Personal', accion: 'APROBAR_CORREO',
    detalle: (d) => ({ cambios: { correo: { antes: d.correoAnterior, despues: d.correo } } }),
  },
  {
    patron: /^panico-app\/correos\/\d+\/rechazar$/, modulo: 'Personal', accion: 'RECHAZAR_CORREO',
    detalle: (d) => ({ datos: { correoActual: d.correoAnterior, correoPedido: d.correo } }),
  },
  { patron: /^panico-app\/personal\/\w+\/cerrar-sesion$/, modulo: 'Personal', accion: 'CERRAR_SESION' },
  { patron: /^panico-app\/personal\/\w+\/quitar-acceso$/, modulo: 'Personal', accion: 'QUITAR_ACCESO' },
  { patron: /^panico-app\/usuarios\/bloquear$/, modulo: 'Botón de pánico', accion: 'BLOQUEAR' },
  { patron: /^panico-app\/usuarios\/\d+\/restablecer-password$/, modulo: 'Botón de pánico', accion: 'RESTABLECER_CLAVE' },
  { patron: /^panico-app\/usuarios\/\d+\/desbloquear$/, modulo: 'Botón de pánico', accion: 'DESBLOQUEAR' },

  { patron: /^incidencias\/\d+\/estado$/, modulo: 'Incidencias', accion: 'CAMBIAR_ESTADO', modelo: INCIDENCIA },
  { patron: /^incidencias\/\d+\/atencion$/, modulo: 'Incidencias', accion: 'EDITAR', modelo: INCIDENCIA },
  {
    patron: /^incidencias\/\d+\/serenos$/,
    modulo: 'Incidencias',
    accion: 'ASIGNAR',
    modelo: INCIDENCIA,
    relacion: {
      campo: 'serenos',
      cargar: async (prisma, id) =>
        nombres(
          await prisma.incidenciaSereno.findMany({ where: { incidenciaId: id }, include: { sereno: true } }),
          (r) => [r.sereno?.nombres, r.sereno?.apellidoPaterno].filter(Boolean).join(' '),
        ),
    },
  },
  { patron: /^incidencias\/\d+\/evidencias$/, modulo: 'Evidencias', accion: 'CREAR' },
  { patron: /^evidencias\//, modulo: 'Evidencias' },
  { patron: /^incidencias(\/\d+)?$/, modulo: 'Incidencias', modelo: INCIDENCIA },

  {
    patron: /^usuarios\/\d+\/roles$/,
    modulo: 'Usuarios',
    accion: 'ASIGNAR',
    modelo: USUARIO,
    relacion: {
      campo: 'roles',
      cargar: async (prisma, id) =>
        nombres(await prisma.usuarioRol.findMany({ where: { usuarioId: id }, include: { rol: true } }), (r) => r.rol?.nombre),
    },
  },
  { patron: /^usuarios(\/\d+)?$/, modulo: 'Usuarios', modelo: USUARIO },

  {
    patron: /^roles\/\d+\/permisos$/,
    modulo: 'Roles',
    accion: 'ASIGNAR',
    modelo: ROL,
    relacion: {
      campo: 'permisos',
      cargar: async (prisma, id) =>
        nombres(await prisma.rolPermiso.findMany({ where: { rolId: id }, include: { permiso: true } }), (r) => r.permiso?.nombre),
    },
  },
  {
    patron: /^roles\/\d+\/jurisdicciones$/,
    modulo: 'Roles',
    accion: 'ASIGNAR',
    modelo: ROL,
    relacion: {
      campo: 'jurisdicciones',
      cargar: async (prisma, id) =>
        nombres(
          await prisma.rolJurisdiccion.findMany({ where: { rolId: id }, include: { jurisdiccion: true } }),
          (r) => r.jurisdiccion?.nombre,
        ),
    },
  },
  { patron: /^roles(\/\d+)?$/, modulo: 'Roles', modelo: ROL },

  { patron: /^serenos\/sync$/, modulo: 'Serenos', accion: 'SINCRONIZAR' },
  { patron: /^serenos\/\d+\/estado$/, modulo: 'Serenos', accion: 'CAMBIAR_ESTADO', modelo: SERENO },
  { patron: /^serenos(\/\d+)?$/, modulo: 'Serenos', modelo: SERENO },

  // Puntos GPS de las unidades: son miles al día, no son acciones de usuario
  { patron: /^rutas/, modulo: 'Rutas', omitir: true },
  { patron: /^gestionate\/sincronizar$/, modulo: 'Personal', accion: 'SINCRONIZAR' },
  { patron: /^gestionate\//, modulo: 'Personal' },
  ...Object.entries(CATALOGOS).map(([seg, modelo]) => ({
    patron: new RegExp(`^catalogos/${seg}(/\\d+)?$`),
    modulo: `Catálogos - ${seg}`,
    modelo,
  })),
];

/** Llaves foráneas que se muestran con su nombre y no con el id. */
export const FK_LEGIBLES: Record<string, ModeloAuditado> = {
  areaId:             M('area', 'nombre'),
  unidadId:           M('unidad'),
  tipoCasoId:         M('tipoCaso'),
  subTipoCasoId:      M('subTipoCaso'),
  tipoReportanteId:   M('tipoReportante'),
  severidadId:        M('severidad'),
  jurisdiccionId:     M('jurisdiccion', 'nombre'),
  situacionId:        M('estadoIncidencia'),
  medioId:            M('medioReporte'),
  operadorId:         M('operador'),
  estadoProcesoId:    M('estadoProceso'),
  generoAgresorId:    M('generoAgresor'),
  generoVictimaId:    M('generoVictima'),
  severidadProcesoId: M('severidadProceso'),
  cargoSerenoId:      M('cargoSereno'),
  usuarioId:          M('usuario', 'username'),
};

/** Nunca se guardan en la auditoría. */
export const CAMPOS_SENSIBLES = new Set([
  'password',
  'passwordHash',
  'refreshToken',
  'accessToken',
  'token',
]);

/** No aportan al "qué cambió". */
export const CAMPOS_IGNORADOS = new Set(['createdAt', 'updatedAt', ...CAMPOS_SENSIBLES]);
