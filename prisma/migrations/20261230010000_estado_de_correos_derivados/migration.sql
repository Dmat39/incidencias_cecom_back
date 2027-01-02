-- El correo de una derivación sale en segundo plano: aquí se ve si ya salió o si falló
ALTER TABLE "derivaciones" ADD COLUMN "estado" TEXT NOT NULL DEFAULT 'ENVIADO';
