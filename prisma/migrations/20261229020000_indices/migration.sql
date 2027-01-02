-- Solo agrega índices: no cambia ni borra ningún dato.
CREATE INDEX "incidencias_createdAt_idx" ON "incidencias"("createdAt");
CREATE INDEX "incidencias_areaId_createdAt_idx" ON "incidencias"("areaId", "createdAt");
CREATE INDEX "incidencias_registradoEn_idx" ON "incidencias"("registradoEn");
CREATE INDEX "incidencias_tipoCasoId_idx" ON "incidencias"("tipoCasoId");
CREATE INDEX "incidencias_unidadId_idx" ON "incidencias"("unidadId");
CREATE INDEX "evidencias_incidenciaId_idx" ON "evidencias"("incidenciaId");
CREATE INDEX "auditoria_usuarios_createdAt_idx" ON "auditoria_usuarios"("createdAt");
CREATE INDEX "refresh_tokens_usuarioId_idx" ON "refresh_tokens"("usuarioId");

-- Buscar por una parte del código o de la dirección. Si el servidor no tiene pg_trgm o el usuario
-- no puede activarlo, se omite: las búsquedas funcionan igual, solo que más lentas.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX "incidencias_codigoIncidencia_trgm_idx" ON "incidencias" USING gin ("codigoIncidencia" gin_trgm_ops);
  CREATE INDEX "incidencias_direccion_trgm_idx" ON "incidencias" USING gin ("direccion" gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Sin pg_trgm: %', SQLERRM;
END $$;
