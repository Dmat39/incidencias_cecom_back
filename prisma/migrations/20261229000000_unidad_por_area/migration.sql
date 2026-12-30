-- Solo agrega: ninguna incidencia cambia.

-- Unidad con la que se registran las incidencias de cada área
ALTER TABLE "areas" ADD COLUMN "unidadId" INTEGER;
ALTER TABLE "areas" ADD CONSTRAINT "areas_unidadId_fkey" FOREIGN KEY ("unidadId") REFERENCES "unidades"("id") ON DELETE SET NULL ON UPDATE CASCADE;
UPDATE "areas" a SET "unidadId" = (
  SELECT min(u."id") FROM "unidades" u
  WHERE u."habilitado" AND upper(u."descripcion") LIKE CASE a."codigo"
    WHEN 'SERENAZGO' THEN 'SERENAZGO%' WHEN 'FISCALIZACION' THEN 'FISCALIZACI%' WHEN 'TRANSPORTE' THEN 'TRANSPORTE%' END
);

-- Todas clasifican con tipo y subtipo: con los suyos o, mientras no los tengan, con los de Serenazgo
ALTER TABLE "areas" ALTER COLUMN "usaTipos" SET DEFAULT true;
UPDATE "areas" SET "usaTipos" = true;
