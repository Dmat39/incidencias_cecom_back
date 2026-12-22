# Despliegue: login único SVI + auditoría — backend CECOM (incidencias_cecom_back)

> Instrucciones para Claude Code en el servidor. El usuario ya hizo él mismo el
> `git pull` y el backup de la base `incidencias_cecom`.
> Despliega este backend **antes** que `srvi_backend`.

## Reglas para este despliegue

- **El `git pull` y los backups de las bases los hace el usuario, antes de pedirte esto.** No ejecutes `git pull`, `git fetch`, `git checkout`, `git reset` ni ningún backup o `pg_dump`, y no verifiques si ya se hicieron (ni el estado de git ni los backups). Trabaja con el código tal como está.
- No imprimas valores del `.env` (secretos). Para comparar dos secretos, compáralos con un script; no los muestres.
- No ejecutes `prisma migrate dev`, `prisma db push` ni `prisma migrate reset`. Este cambio **no toca el schema de Prisma**.
- Los scripts SQL que modifican datos: primero ejecuta la consulta de revisión, muestra el resultado al usuario y **pide confirmación antes del `COMMIT`**.
- Si algo falla, detente y avísale al usuario; no improvises arreglos en la base de producción.

## Qué cambió (para que entiendas lo que despliegas)

| Área | Cambio |
|---|---|
| `src/svi/` (nuevo) | `POST /api/v1/svi/token`: emite el token del SVI a partir de la sesión CECOM (login único, exige el módulo `svi` en el rol). `POST /api/v1/svi/eventos`: el srvi_backend envía **cada acción** de la validación (crear, tomar, devolver, liberar, aprobar, rechazar, error); CECOM la registra en su auditoría (módulo "SVI - Validación", la única auditoría del sistema) y, al aprobar, emite `nueva-incidencia` por socket. Solo acepta un token de servicio (`svc: 'srvi'`) firmado con `SVI_JWT_SECRET`. |
| `src/auditoria/` | La auditoría ahora guarda antes → después (con nombres, no ids), login correcto y fallido con IP, logout, ingreso al SVI, exportaciones, botón de pánico, asignación de roles/permisos. Ya no guarda tokens. Reglas por ruta en `auditoria.reglas.ts`. Filtros `desde`/`hasta` en `GET /auditoria/usuarios`. |
| `src/auth/` | Registra `LOGIN` y `LOGIN_FALLIDO` (motivo + IP). La respuesta al usuario no cambia. |
| `src/panico-app/` | La incidencia creada desde una alerta guarda `usuarioId` del operador; bloquear/desbloquear usan el usuario de la sesión, no el `operadorRef` del navegador. |

No hay dependencias nuevas ni cambios en `prisma/schema.prisma`.

## Pasos

### 1. Variables de entorno (`.env`)

Agrega, si no existen:

```env
SVI_JWT_SECRET="<el mismo valor que JWT_SECRET del .env de srvi_backend>"
SVI_JWT_EXPIRES_IN="8h"
```

- `SVI_JWT_SECRET` **debe ser idéntico** al `JWT_SECRET` del srvi_backend de producción. Pídele al usuario el valor o la ruta del `.env` del srvi_backend si está en este mismo servidor, y compáralos sin imprimirlos.
- Sin esta variable el backend arranca igual, pero `/svi/token` responde 503 y `/svi/eventos` 401.

### 2. Instalar y compilar

```bash
npm ci          # o el gestor que se use siempre en este servidor
npx prisma generate
npm run build
```

`npm run build` no debe mostrar errores de TypeScript.

### 3. Reiniciar el servicio

Averigua cómo corre hoy (por ejemplo `pm2 list`, `systemctl status ...`, un `docker ps`) y reinícialo **de la misma forma**. Ojo: el build de Nest deja el arranque en `dist/src/main.js` (no en `dist/main.js`); usa el mismo comando que ya está configurado en el servidor.

Revisa los logs de arranque: deben aparecer las rutas `/api/v1/svi/token` y `/api/v1/svi/eventos` y ningún error.

### 4. Limpiar los tokens viejos de la auditoría (con confirmación)

La auditoría anterior guardó el `refreshToken` del body de `/auth/refresh` y `/auth/logout` (en local eran ~27 000 filas, módulo "Sistema").

Ejecuta `prisma/sql/2026-11-03_limpiar_tokens_auditoria.sql` contra la base de CECOM (la de `DATABASE_URL`):

1. Corre solo el `SELECT count(*)` y muéstrale el número al usuario.
2. Corre el `BEGIN` + `UPDATE`, muestra cuántas filas afectó y **pide confirmación** antes del `COMMIT` (o `ROLLBACK`).

Solo quita las llaves de token del JSON `detalles`; no borra registros.

### 5. Verificaciones

1. Login correcto desde el front → en **Auditoría** aparece "Inicio de sesión" con la IP.
2. Login con contraseña errónea → aparece "Login fallido" con motivo "Contraseña incorrecta".
3. Editar una incidencia (por ejemplo la severidad) → al abrir el registro de auditoría se ve `Severidad: ALTA → CRÍTICA`.
4. `POST /api/v1/svi/eventos` sin token debe responder **401**:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:<PUERTO>/api/v1/svi/eventos
   ```
5. Con un usuario validador logueado, `POST /api/v1/svi/token` responde **201** con `{ token, userId, rol }`.
6. El rol de los validadores debe tener el módulo/permiso **`svi`** en *Roles*; si no, ven "Tu rol no tiene acceso al módulo SVI".

## Si hay que volver atrás

Avísale al usuario; él vuelve el código a la versión anterior. Cuando te lo indique:

```bash
npm ci && npx prisma generate && npm run build
# reiniciar el servicio igual que en el paso 3
```

No hay cambios de base que revertir (el paso 4 solo quitó tokens, no hace falta restaurarlos).
