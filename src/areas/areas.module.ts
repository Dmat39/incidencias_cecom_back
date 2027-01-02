import { Module } from '@nestjs/common';
import { AreasDerivacionController } from './areas-derivacion.controller';
import { AreasController } from './areas.controller';

@Module({
  controllers: [AreasController, AreasDerivacionController],
})
export class AreasModule {}
