-- El estado CERRADA deja de existir: sus incidencias pasan a ATENDIDA y ya no se puede elegir.
-- Solo cambia el estado de esas incidencias; no se borra ninguna fila.
UPDATE "incidencias" SET "situacionId" = (
  SELECT min("id") FROM "estado_incidencias" WHERE upper(trim("descripcion")) = 'ATENDIDA' AND "habilitado"
)
WHERE "situacionId" IN (SELECT "id" FROM "estado_incidencias" WHERE upper(trim("descripcion")) = 'CERRADA')
  AND EXISTS (SELECT 1 FROM "estado_incidencias" WHERE upper(trim("descripcion")) = 'ATENDIDA' AND "habilitado");

UPDATE "estado_incidencias" e SET "habilitado" = false
WHERE upper(trim(e."descripcion")) = 'CERRADA'
  AND NOT EXISTS (SELECT 1 FROM "incidencias" i WHERE i."situacionId" = e."id");
