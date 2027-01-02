import { IsInt, Matches, Max, Min } from 'class-validator';

export class EnviarCodigoDto {
  @Matches(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/) codigo: string;
  @IsInt() @Min(1) @Max(1440) minutos: number;
}
