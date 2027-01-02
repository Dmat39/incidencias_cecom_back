import { IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID } from 'class-validator';

export const ACCIONES_SVI = [
  'CREAR',               // el sereno envió la pre-incidencia
  'SELECCIONAR',         // un validador la tomó
  'CANCELAR',            // la devolvió sin registrar
  'LIBERAR_DESCONEXION', // se cerró su navegador / se cortó la red
  'LIBERAR_REINICIO',    // se reinició el SVI con ella tomada
  'APROBAR',
  'ERROR_APROBAR',
  'RECHAZAR',
] as const;
export type AccionSvi = (typeof ACCIONES_SVI)[number];

/** Lo que el svi-backend avisa a CECOM en cada paso de la validación. */
export class EventoSviDto {
  @IsIn(ACCIONES_SVI)
  accion: AccionSvi;

  @IsUUID()
  preincidenciaId: string;

  /** Usuario CECOM; no viene en CREAR (sereno) ni en LIBERAR_REINICIO. */
  @IsOptional()
  @IsInt()
  usuarioId?: number;

  /** Incidencia CECOM creada (solo al aprobar). */
  @IsOptional()
  @IsInt()
  incidenciaId?: number;

  @IsOptional()
  @IsString()
  codigoIncidencia?: string;

  @IsOptional()
  @IsObject()
  detalles?: Record<string, any>;
}
