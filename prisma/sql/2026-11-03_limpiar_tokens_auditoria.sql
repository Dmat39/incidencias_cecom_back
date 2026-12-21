-- La auditoría anterior guardaba el cuerpo de /auth/refresh y /auth/logout,
-- con el refreshToken incluido (módulo "Sistema", acción CREAR). Esos tokens
-- ya están revocados, pero no deben quedar en una tabla que leen los admins.

-- 1) Cuántos hay
SELECT count(*) FROM auditoria_usuarios WHERE detalles ? 'refreshToken';

-- 2) Quitar solo el token, conservando el resto del registro
BEGIN;
UPDATE auditoria_usuarios
SET detalles = detalles - 'refreshToken' - 'accessToken' - 'token'
WHERE detalles ?| array['refreshToken', 'accessToken', 'token'];
-- Revisar el número de filas y luego: COMMIT;  (o ROLLBACK;)
