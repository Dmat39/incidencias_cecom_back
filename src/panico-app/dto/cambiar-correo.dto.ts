import { IsString, MaxLength } from 'class-validator';

export class CambiarCorreoDto {
  @IsString() @MaxLength(150) correo: string;
}
