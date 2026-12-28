-- Solo agrega: no borra ni cambia columnas existentes.
-- Copia del personal de Gestionate (única fuente). Se llena sola al arrancar el backend.
CREATE TABLE "personal" (
    "id" SERIAL NOT NULL,
    "gestionateId" TEXT NOT NULL,
    "dni" TEXT NOT NULL,
    "nombres" TEXT NOT NULL,
    "apellidos" TEXT NOT NULL,
    "celular" TEXT,
    "cargo" TEXT NOT NULL,
    "subgerencia" TEXT NOT NULL,
    "jurisdiccion" TEXT,
    "turno" TEXT,
    "estado" TEXT NOT NULL,
    "areaId" INTEGER,
    "sincronizadoEn" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "personal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "personal_dni_key" ON "personal"("dni");
CREATE INDEX "personal_gestionateId_idx" ON "personal"("gestionateId");
CREATE INDEX "personal_estado_areaId_idx" ON "personal"("estado", "areaId");
ALTER TABLE "personal" ADD CONSTRAINT "personal_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "areas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Las cuentas actuales quedan sin DNI (siguen entrando) hasta vincularlas con scripts/vincular-usuarios.ts
ALTER TABLE "usuarios" ADD COLUMN "dni" TEXT;
CREATE UNIQUE INDEX "usuarios_dni_key" ON "usuarios"("dni");
ALTER TABLE "usuarios" ADD CONSTRAINT "usuarios_dni_fkey" FOREIGN KEY ("dni") REFERENCES "personal"("dni") ON DELETE RESTRICT ON UPDATE CASCADE;
