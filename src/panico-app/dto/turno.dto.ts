import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class TomarTurnoDto {
  /** Pestaña que lo abre: al cerrarla o perder la conexión el caso queda libre */
  @IsOptional() @IsString() @MaxLength(64) socketId?: string;
  /** Quitárselo a quien lo tiene. Solo quien supervisa */
  @IsOptional() @IsBoolean() forzar?: boolean;
}

export class SoltarTurnoDto {
  @IsString() @MaxLength(64) socketId: string;
}
