import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';

export class CreateUsuarioDto {
  // Identifica a la persona en Gestionate: de ahí salen los nombres y el área
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  dni?: string;

  // Gerentes y subgerentes que no están en Gestionate: va en lugar del DNI
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  cargoAutoridad?: string | null;

  // Persona nueva que Gestionate todavía no tiene: entra con este DNI por vincular
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{8}$/, { message: 'El DNI debe tener 8 dígitos' })
  dniPendiente?: string;

  // Solo para cuentas sin DNI: en las demás el nombre viene de Gestionate
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  nombres?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  apellidos?: string;

  @ApiProperty()
  @IsEmail()
  email: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  username?: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MinLength(6)
  password: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  habilitado?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  medioId?: number;

  // Define qué incidencias ve. Sin valor: la de su subgerencia, o la de quien lo crea
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  areaId?: number;

  // Acepta nombres de roles (ej: ['admin', 'operador'])
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  roles?: string[];
}
