-- Gerentes y subgerentes que no están en Gestionate: entran con su cargo en lugar del DNI
ALTER TABLE "usuarios" ADD COLUMN "cargoAutoridad" TEXT;
