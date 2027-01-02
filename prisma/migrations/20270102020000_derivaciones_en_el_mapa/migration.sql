-- A qué subgerencia se envió el caso: es una capa del mapa en vivo
ALTER TABLE "derivaciones" ADD COLUMN "subgerenciaId" INTEGER;
ALTER TABLE "derivaciones" ADD CONSTRAINT "derivaciones_subgerenciaId_fkey" FOREIGN KEY ("subgerenciaId") REFERENCES "areas_derivacion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
