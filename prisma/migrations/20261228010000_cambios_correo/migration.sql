-- Correo que el trabajador pidió desde la app y CECOM aprobó. Gestionate no lo pisa al sincronizar
ALTER TABLE "personal" ADD COLUMN "correoActualizado" TEXT;

CREATE TABLE "cambios_correo" (
    "id" SERIAL NOT NULL,
    "dni" TEXT NOT NULL,
    "correoAnterior" TEXT,
    "correoNuevo" TEXT NOT NULL,
    "estado" TEXT NOT NULL DEFAULT 'PENDIENTE',
    "resueltoPor" TEXT,
    "resueltoEn" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cambios_correo_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "cambios_correo_dni_createdAt_idx" ON "cambios_correo"("dni", "createdAt");

-- Un solo pedido por revisar por persona
CREATE UNIQUE INDEX "cambios_correo_pendiente_key" ON "cambios_correo"("dni") WHERE "estado" = 'PENDIENTE';
