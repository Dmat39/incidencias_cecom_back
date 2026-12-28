-- Btp y Validador abren los mismos módulos: queda solo Validador.
-- Si en esta base btp tiene algún módulo que validador no tiene, o jurisdicciones
-- propias, no se toca nada: unirlos cambiaría lo que ve alguien.
DO $$
DECLARE
  btp INT := (SELECT "id" FROM "roles" WHERE "nombre" = 'btp');
  validador INT := (SELECT "id" FROM "roles" WHERE "nombre" = 'validador');
BEGIN
  IF btp IS NULL OR validador IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT "permisoId" FROM "rol_permisos" WHERE "rolId" = btp
    EXCEPT
    SELECT "permisoId" FROM "rol_permisos" WHERE "rolId" = validador
  ) OR EXISTS (SELECT 1 FROM "rol_jurisdicciones" WHERE "rolId" IN (btp, validador)) THEN
    RAISE NOTICE 'btp y validador no son equivalentes: no se unen';
    RETURN;
  END IF;

  INSERT INTO "usuario_roles" ("usuarioId", "rolId")
  SELECT "usuarioId", validador FROM "usuario_roles" WHERE "rolId" = btp
  ON CONFLICT DO NOTHING;

  DELETE FROM "usuario_roles" WHERE "rolId" = btp;
  DELETE FROM "roles" WHERE "id" = btp;
END $$;
