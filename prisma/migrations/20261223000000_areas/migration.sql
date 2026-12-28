-- Solo agrega: no borra ni cambia columnas existentes.
CREATE TABLE "areas" (
    "id" SERIAL NOT NULL,
    "codigo" TEXT NOT NULL,
    "nombre" TEXT NOT NULL,
    "habilitado" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "areas_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "areas_codigo_key" ON "areas"("codigo");

INSERT INTO "areas" ("id", "codigo", "nombre") VALUES
    (1, 'SERENAZGO', 'Serenazgo'),
    (2, 'FISCALIZACION', 'Fiscalización'),
    (3, 'TRANSPORTE', 'Transporte');
SELECT setval(pg_get_serial_sequence('"areas"', 'id'), 3);

-- Por defecto Serenazgo: los usuarios actuales, y también lo que inserte el SVI
-- o una versión anterior del backend, que no conocen esta columna.
ALTER TABLE "usuarios" ADD COLUMN "areaId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "incidencias" ADD COLUMN "areaId" INTEGER NOT NULL DEFAULT 1;

-- Histórico: Policía y Bomberos se quedan en Serenazgo.
UPDATE "incidencias" SET "areaId" = 2
  WHERE "unidadId" IN (SELECT "id" FROM "unidades" WHERE upper("descripcion") LIKE 'FISCALIZACI%');
UPDATE "incidencias" SET "areaId" = 3
  WHERE "unidadId" IN (SELECT "id" FROM "unidades" WHERE upper("descripcion") LIKE 'TRANSPORTE%');

CREATE INDEX "incidencias_areaId_registradoEn_idx" ON "incidencias"("areaId", "registradoEn");

ALTER TABLE "usuarios" ADD CONSTRAINT "usuarios_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "incidencias" ADD CONSTRAINT "incidencias_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
