import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SviService } from './svi.service';
import { EventoSviDto } from './dto/evento-svi.dto';

/**
 * Llamada servidor a servidor desde el svi-backend: no usa la sesión de un
 * usuario sino un token de servicio firmado con SVI_JWT_SECRET.
 */
@ApiExcludeController()
@Controller('svi')
export class SviEventosController {
  constructor(private sviService: SviService) {}

  @Post('eventos')
  @HttpCode(204)
  async evento(@Headers('authorization') auth: string | undefined, @Body() dto: EventoSviDto) {
    await this.sviService.registrarEvento(auth, dto);
  }
}
