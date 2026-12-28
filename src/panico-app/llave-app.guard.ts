import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

/** Solo el backend de las apps. Sin llave configurada no responde. */
@Injectable()
export class LlaveAppGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const llave = process.env.PANICO_API_KEY;
    if (!llave || ctx.switchToHttp().getRequest().headers['x-api-key'] !== llave) {
      throw new UnauthorizedException('API key inválida');
    }
    return true;
  }
}
