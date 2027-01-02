-- Enlace firme entre lo que llega de la app y su incidencia. Antes era solo un texto en la
-- descripción: se perdía al editarla y no impedía crear dos incidencias del mismo aviso.
ALTER TABLE "incidencias" ADD COLUMN "alertaAppId" INTEGER, ADD COLUMN "reporteAppId" INTEGER;

-- Recupera los enlaces existentes. Si un aviso ya tenía varias incidencias, el enlace queda en la primera.
UPDATE "incidencias" i SET "alertaAppId" = x.origen
FROM (
    SELECT DISTINCT ON (origen) id, origen FROM (
        SELECT id, substring(descripcion from 'ID Alerta App: #(\d{1,9})(?:\D|$)')::int AS origen FROM "incidencias"
        WHERE descripcion LIKE '%ID Alerta App: #%'
    ) t WHERE origen IS NOT NULL ORDER BY origen, id
) x WHERE x.id = i.id;

UPDATE "incidencias" i SET "reporteAppId" = x.origen
FROM (
    SELECT DISTINCT ON (origen) id, origen FROM (
        SELECT id, substring(descripcion from 'ID Reporte App: #(\d{1,9})(?:\D|$)')::int AS origen FROM "incidencias"
        WHERE descripcion LIKE '%ID Reporte App: #%'
    ) t WHERE origen IS NOT NULL ORDER BY origen, id
) x WHERE x.id = i.id;

CREATE UNIQUE INDEX "incidencias_alertaAppId_key" ON "incidencias"("alertaAppId");
CREATE UNIQUE INDEX "incidencias_reporteAppId_key" ON "incidencias"("reporteAppId");
