-- Solo agrega: ningún rol, usuario ni incidencia pierde datos.

-- Tipos y subtipos son de Serenazgo; las demás áreas registran sin ellos
ALTER TABLE "areas" ADD COLUMN "usaTipos" BOOLEAN NOT NULL DEFAULT false;
UPDATE "areas" SET "usaTipos" = true WHERE "codigo" = 'SERENAZGO';

-- Qué recibe y qué puede hacer cada rol. categorias y origenes vacíos = todo
ALTER TABLE "roles"
    ADD COLUMN "categorias" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "origenes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "acciones" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
-- Los roles que ya existen siguen pudiendo lo mismo que hoy
UPDATE "roles" SET "acciones" = ARRAY['validar', 'descartar', 'derivar', 'editar', 'eliminar'];

CREATE TABLE "derivaciones" (
    "id" SERIAL NOT NULL,
    "clase" TEXT NOT NULL,
    "avisoId" INTEGER NOT NULL,
    "medio" TEXT NOT NULL,
    "areaId" INTEGER,
    "destino" TEXT NOT NULL,
    "motivo" TEXT NOT NULL,
    "derivadoPor" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "derivaciones_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "derivaciones_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "derivaciones_clase_avisoId_idx" ON "derivaciones"("clase", "avisoId");
