import { ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';
import { CreateUsuarioDto } from './create-usuario.dto';

export class UpdateUsuarioDto extends PartialType(CreateUsuarioDto) {
  // Solo para cuentas sin vincular: en las demás el nombre viene de Gestionate
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  nombres?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  apellidos?: string;
}
