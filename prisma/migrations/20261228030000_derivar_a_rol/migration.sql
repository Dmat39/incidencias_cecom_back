-- Un caso derivado lo recibe solo el rol elegido
ALTER TABLE "derivaciones" ADD COLUMN "rolId" INTEGER;
ALTER TABLE "derivaciones" ADD CONSTRAINT "derivaciones_rolId_fkey" FOREIGN KEY ("rolId") REFERENCES "roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
