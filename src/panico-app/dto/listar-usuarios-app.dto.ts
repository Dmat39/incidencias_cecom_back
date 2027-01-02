import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class ListarUsuariosAppDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit: number = 20;

  /** Nombre, apellido o DNI */
  @IsOptional() @IsString() @MaxLength(100)
  buscar?: string;

  @IsOptional() @IsIn(['ACTIVO', 'BLOQUEADO', 'SUSPENDIDO'])
  estado?: string;
}
