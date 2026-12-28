import { IsEmail, IsInt, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class CodigoVecinoDto {
  @IsEmail() @MaxLength(120) correo: string;
  @IsString() @MaxLength(80) nombres: string;
  @Matches(/^\d{6}$/) codigo: string;
  @IsInt() @Min(1) @Max(1440) minutos: number;
}
