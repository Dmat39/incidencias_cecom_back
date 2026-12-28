import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Length, Matches, MaxLength, ValidateIf } from 'class-validator';

const recortar = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class DerivarDto {
  @IsIn(['AREA', 'CORREO', 'WHATSAPP'])
  medio: 'AREA' | 'CORREO' | 'WHATSAPP';

  @ValidateIf((d: DerivarDto) => d.medio === 'AREA')
  @IsInt({ message: 'Elige el área' })
  areaId?: number;

  /** El rol de esa área que lo recibirá */
  @ValidateIf((d: DerivarDto) => d.medio === 'AREA')
  @IsInt({ message: 'Elige quién lo recibe' })
  rolId?: number;

  @ValidateIf((d: DerivarDto) => d.medio === 'CORREO')
  @Transform(recortar)
  @IsEmail({}, { message: 'Escribe un correo válido' })
  @MaxLength(120)
  correo?: string;

  @ValidateIf((d: DerivarDto) => d.medio === 'WHATSAPP')
  @Matches(/^9\d{8}$/, { message: 'El celular debe tener 9 dígitos y empezar con 9' })
  celular?: string;

  @Transform(recortar)
  @IsString({ message: 'Escribe el motivo' })
  @Length(5, 300, { message: 'Escribe el motivo (mínimo 5 letras)' })
  motivo: string;

  /** Compartir nombre y celular de quien reporta con el destinatario externo */
  @IsOptional() @IsBoolean()
  incluirContacto?: boolean;
}
