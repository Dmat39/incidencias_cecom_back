import { SetMetadata } from '@nestjs/common';
import type { Accion } from '../ambito';

export const ACCION_KEY = 'accion';

/** Además del módulo, el rol debe tener marcada esta acción. */
export const RequiereAccion = (accion: Accion) => SetMetadata(ACCION_KEY, accion);
