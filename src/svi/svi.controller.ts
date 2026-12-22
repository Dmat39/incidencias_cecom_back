import { Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RequierePermiso } from '../auth/decorators/permisos.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SviService } from './svi.service';

@ApiTags('SVI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@RequierePermiso('svi')
@Controller('svi')
export class SviController {
  constructor(private sviService: SviService) {}

  @Post('token')
  @ApiOperation({ summary: 'Token del SVI para el usuario en sesión (sin segundo login)' })
  token(@CurrentUser() user: { id: number; roles: string[] }) {
    return this.sviService.emitirToken(user);
  }
}
