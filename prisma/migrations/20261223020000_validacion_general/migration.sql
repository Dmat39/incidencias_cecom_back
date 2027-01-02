-- El SVI se reemplaza por "Validación general" (permiso "alertas"): quien validaba
-- en el SVI pasa a validar ahí y a ver el mapa. No se quita ningún permiso ni dato.
INSERT INTO "rol_permisos" ("rolId", "permisoId")
SELECT rp."rolId", nuevo."id"
FROM "rol_permisos" rp
JOIN "permisos" svi ON svi."id" = rp."permisoId" AND svi."nombre" = 'svi'
CROSS JOIN "permisos" nuevo
WHERE nuevo."nombre" IN ('alertas', 'mapa')
ON CONFLICT DO NOTHING;

UPDATE "permisos" SET "descripcion" = 'Validación general' WHERE "nombre" = 'alertas';
