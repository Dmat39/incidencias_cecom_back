-- Subgerencias que no usan el sistema: un caso se les deriva por correo
CREATE TABLE "areas_derivacion" (
    "id" SERIAL NOT NULL,
    "nombre" TEXT NOT NULL,
    "correos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "areas_derivacion_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "areas_derivacion_nombre_key" ON "areas_derivacion"("nombre");

INSERT INTO "areas_derivacion" ("nombre") VALUES
  ('Subgerencia de Limpieza Pública'),
  ('Subgerencia de Áreas Verdes y Saneamiento Ambiental'),
  ('Subgerencia de Mantenimiento Urbano'),
  ('Subgerencia de Gestión del Riesgo de Desastres'),
  ('Subgerencia de Catastro y Obras Privadas'),
  ('Subgerencia de Obras Públicas');

-- A cuántas direcciones salió: cuentan para el tope diario de la cuenta de correo
ALTER TABLE "derivaciones" ADD COLUMN "correos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
