-- Personas nuevas que todavía no están en Gestionate: entran mientras un administrador termina de vincularlas
ALTER TABLE "usuarios" ADD COLUMN "dniPendiente" TEXT;
CREATE UNIQUE INDEX "usuarios_dniPendiente_key" ON "usuarios"("dniPendiente");
