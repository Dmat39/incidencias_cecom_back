-- Lo que registra el personal en campo indica de qué área es quien reporta.
-- Serenazgo ya existe; solo se agregan los que falten.
SELECT setval(pg_get_serial_sequence('"tipo_reportantes"', 'id'), (SELECT max("id") FROM "tipo_reportantes"))
WHERE EXISTS (SELECT 1 FROM "tipo_reportantes");

INSERT INTO "tipo_reportantes" ("descripcion", "updatedAt")
SELECT n, now() FROM (VALUES ('FISCALIZACIÓN'), ('TRANSPORTE'), ('PERSONAL MUNICIPAL')) AS v(n)
WHERE NOT EXISTS (SELECT 1 FROM "tipo_reportantes" t WHERE upper(t."descripcion") = v.n);
