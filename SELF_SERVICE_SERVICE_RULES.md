# SELF_SERVICE_SERVICE_RULES — `self_service_service`

BFF (Backend-for-Frontend) del **portal del colaborador**. Servicio hexagonal Fastify 5 + TypeORM.
Schema PostgreSQL `self_service`, exchange RabbitMQ `self_service.events`, puerto `3012`, prefijo HTTP
`/api/v1/self-service`. Permisos del catálogo de identity: `self_service:read` (lecturas),
`self_service:punch` (fichaje y alta de horas extra excepcionales), `team:read` (vistas del
supervisor).

## Rol: agregador, no CRUD

`self_service` **no es dueño de datos de negocio** salvo una tabla propia: `clock_punches` (el
registro de fichaje del empleado). Todo lo demás que muestra el portal lo **compone** llamando a
servicios hermanos por HTTP interno. Es LLAMANTE, nunca callee de rutas internas: no expone ninguna
ruta `/internal/*` ni registra preHandler de "servicio de confianza" entrante.

## Endpoints (todos de cara al usuario, vía Traefik)

| Método | Ruta | Permiso | Compone |
|---|---|---|---|
| GET | `/api/v1/self-service/me/profile` | `self_service:read` | people + absences + time (`active-shift`, `work-sessions/current`) + clock_punches |
| GET | `/api/v1/self-service/me/clock-status` | `self_service:read` | people + time (`work-sessions/current` + `active-shift`) + clock_punches |
| GET | `/api/v1/self-service/me/payslips` | `self_service:read` | people + payroll |
| POST | `/api/v1/self-service/me/clock-punch` | `self_service:punch` | people + time (`work-sessions/punches`) + clock_punches (propio) + Outbox |
| POST | `/api/v1/self-service/me/shift-overruns/:sessionId/answer` | `self_service:punch` | people + time (`work-sessions/:id/overrun-answer`) |
| POST | `/api/v1/self-service/me/overtime-exceptions` | `self_service:punch` | people + time (`overtime-exceptions`, escritura) |
| GET | `/api/v1/self-service/me/overtime-requests` | `self_service:read` | people + time (`overtime-requests`) |
| GET | `/api/v1/self-service/me/overtime-balance` | `self_service:read` | people + time (`overtime-balance`) |
| GET | `/api/v1/self-service/team/overtime-exceptions` | `team:read` | time (`team/overtime-exceptions`) |
| POST | `/api/v1/self-service/team/overtime-exceptions/:id/validation` | `team:read` | time (`team/overtime-exceptions/:id/validation`, escritura) |
| GET | `/api/v1/self-service/me/documents` | `self_service:read` | people + documents (`employees/:id/documents`) |
| GET | `/api/v1/self-service/me/documents/:documentId/content` | `self_service:read` | people + documents (`:id/content`, `x-employee-id`) |
| GET | `/api/v1/self-service/me/documents/upload-policy` | `self_service:punch` | documents (`upload-policy`) |
| POST | `/api/v1/self-service/me/evidence` | `self_service:punch` | people + documents (`evidence`, escritura, stream) |
| GET | `/api/v1/self-service/me/deliveries` | `self_service:read` | people + documents (`employees/:id/deliveries`, lectura) |
| POST | `/api/v1/self-service/me/deliveries/:deliveryId/open` | `self_service:read` | people + documents (`employees/:id/deliveries/:id/open`, ESCRITURA) |
| GET | `/api/v1/self-service/me/deliveries/:deliveryId/content` | `self_service:read` | people + documents (`employees/:id/deliveries/:id/content`, lectura, stream) |
| POST | `/api/v1/self-service/me/deliveries/:deliveryId/acknowledge` | `self_service:read` | people + documents (`employees/:id/deliveries/:id/acknowledge`, ESCRITURA) |
| GET | `/api/v1/self-service/me/signatures?scope&cursor` | `self_service:read` | people + documents (`internal/signatures`, lectura) |
| GET | `/api/v1/self-service/me/signatures/:signerId` | `self_service:read` | people + documents (`internal/signatures/:id`, lectura) |
| POST | `/api/v1/self-service/me/signatures/:signerId/open` | `self_service:read` | people + documents (`…/open`, ESCRITURA) |
| GET | `/api/v1/self-service/me/signatures/:signerId/content` | `self_service:read` | people + documents (`…/content`, lectura, stream) |
| GET | `/api/v1/self-service/me/signatures/:signerId/final/content` | `self_service:read` | people + documents (`…/final/content`, lectura, stream) |
| POST | `/api/v1/self-service/me/signatures/:signerId/step-up` | `self_service:read` | people + documents (`…/step-up`, ESCRITURA, 201) |
| POST | `/api/v1/self-service/me/signatures/:signerId/sign` · `/approve` · `/decline` | `self_service:read` | people + documents (`…/sign` · `/approve` · `/decline`, ESCRITURA) |
| GET | `/api/v1/self-service/me/overtime-requests/:id/evidence/:documentId` | `self_service:read` | people + time (`evidence-access`) + documents |
| GET | `/api/v1/self-service/team/overtime-exceptions/:id/evidence/:documentId` | `team:read` | people + time (`evidence-access`) + documents |
| GET | `/api/v1/self-service/me/enps` | `self_service:read` | people + talent (`enps/pending`, lectura) |
| POST | `/api/v1/self-service/me/enps/:campaignId` | `self_service:punch` | people + talent (`enps/campaigns/:id/responses`, escritura) |
| GET | `/api/v1/self-service/me/custom-fields` | `self_service:read` | people (`/employees/me`) + people interno (`internal/self-custom-fields`, clave de lectura del canal people, sin secreto nuevo; solo `visibility = SELF`, Lote 8.1) |
| GET | `/api/v1/self-service/me/tasks` | `self_service:read` | people (`/employees/me`) + people interno (`internal/self-tasks?employeeId=`, clave de LECTURA; Lote 8.5A) |
| POST | `/api/v1/self-service/me/tasks/:taskId/complete` | `self_service:read` | people (`/employees/me`) + people interno (`internal/self-tasks/:taskId/complete`, clave de ESCRITURA; Lote 8.5A) |
| PUT | `/api/v1/self-service/me/tasks/:taskId/custom-field` | `self_service:read` | people (`/employees/me`) + people interno (`PUT internal/self-tasks/:taskId/custom-field`, clave de ESCRITURA, un solo intento; limitador 30/min por usuario; Lote 8.5B) |
| GET | `/api/v1/self-service/me/team-tasks` | `team:read` | people (`/employees/me`) + people interno (`internal/team-tasks?managerEmployeeId=`, clave de LECTURA; Lote 8.5A) |

Ruta de red interna (sin autenticación, como `/metrics`; **Traefik debe excluirla** porque cuelga del
prefijo público): `GET /api/v1/self-service/docs/openapi.json`, el OpenAPI publicado (DEC-16 = A).

El principal verificado trae `userId`, no `employeeId`. **El `employeeId` se resuelve SIEMPRE vía
people** (único dueño del vínculo `userId↔empleado`) antes de consultar a los demás.

## Dos mecanismos de auth saliente

1. **people — pass-through del token del usuario.** `self_service` reenvía el `Authorization: Bearer`
   del usuario a `GET /api/v1/people/employees/me`; people resuelve su propia ficha y lo autoriza con
   `self_service:read`. Es el ÚNICO cliente que reenvía el token.
2. **payroll / absences / time — confianza per-pair (D2).** NO reenvían el token. `self_service` se
   identifica con `X-Service-Name: self-service` + `X-Internal-Api-Key: <clave per-pair dedicada>` +
   `X-Tenant-Id: <tenantId del principal>`. Cada hermano valida esa clave contra SU allowlist y acota
   por RLS con el `tenantId` recibido. El compromiso de una clave per-pair no habilita a las otras.
3. **time, jornada consolidada (`/api/v1/time/internal/work-sessions/*`, Lote 4.4B1, guardian C12/C13).**
   Como (2) más `X-Acting-User-Id: <userId del principal verificado>`. Catálogo de escritura separado:
   los POST (`punches`, `overrun-answer`) usan la clave de ESCRITURA (`TIME_INTERNAL_WRITE_KEY_FILE`,
   secreto `people_internal_write_key_self_service`); el GET (`current`), la de lectura de time. Las
   dos claves deben ser distintas (fail-fast).

Las nueve claves (sin claves nuevas en los Lotes 8.4A, 8.5A ni 8.5B) (interna de identity + 4 per-pair de lectura + las de escritura hacia time y documents + las dos de talent) se leen de Docker secrets al construir
el servidor HTTP (`http-secrets.ts`), 43 chars base64url, fail-fast. Nunca se escriben en logs.

## Saldo de vacaciones no autoritativo en v1.0 (MD-10, DEC-81)

`vacationDaysAvailable` de `GET /self-service/me` (`self-portal.dto.ts`) se compone de la ruta interna `leave-balance` de people, cuya fila `absences.leave_balances` es **estática** en v1.0 (solo la escriben los seeds; no se descuenta al aprobar ni la alimenta el devengo LOTTT). El campo **no es autoritativo**: el SPA no lo muestra (`frontend_rrhh/src/core/config/leaveBalance.ts`) y ningún consumidor nuevo debe apoyarse en él hasta el Lote 8.2B (libro de movimientos en people). El contrato OpenAPI no cambia (hotfix solo de frontend en `release/v1.0`).

## Resiliencia de la composición

- Fuente **PRIMARIA** de `/me/profile`: people. Si falla, el perfil falla (no hay empleado que
  mostrar); el error se mapea al usuario (401/403/404 → `SELF_PROFILE_NOT_LINKED`, 5xx/red →
  `SELF_UPSTREAM_UNAVAILABLE`).
- Fuentes **SECUNDARIAS** del perfil: absences (días de vacaciones) y time (turno activo). Su caída
  NO rompe el perfil: degradan a `vacationDaysAvailable = 0`, `activeShiftName = "Sin turno asignado"`
  y estado de jornada sobre el día natural VET.
- time es **PRIMARIO** de `GET /me/clock-status` (`work-sessions/current` y `active-shift`), de
  `POST /me/clock-punch` (`work-sessions/punches`) y de la respuesta al aviso: su caída, un 4xx no
  previsto o un contrato de respuesta roto responden 503 `SSVSLF0002` (fail-closed, nada se escribe).
  En `/me/profile` la jornada es SECUNDARIA: sin ella `currentClockStatus` degrada a `NOT_STARTED`.
- Toda llamada saliente usa el núcleo `internal-http.ts`: timeout por `AbortController`, backoff
  exponencial con jitter y reintento SOLO ante fallo transitorio (429/5xx/red). Un 4xx de contrato no
  se reintenta.

## Fichaje (`clock_punches`) y máquina de estados

- `clock_punches` es POR-TENANT (`tenant_id` + RLS) y **APPEND-ONLY**: privilegios `SELECT, INSERT`
  (sin UPDATE/DELETE a nivel de PostgreSQL — el "append-only" es un invariante del esquema, no una
  convención). Es el log de lo que pulsa el empleado; la **autoridad de la jornada es people**
  (jornada consolidada, GAP-043, Lote 4.4B1). El BFF ya no valida ventana ni transiciones
  (`assertPunchAllowed` retirado, guardian C25).
- `POST /me/clock-punch`: `Idempotency-Key` opcional (uuid v4; vacía, repetida o inválida → 422
  `SSVCOM0001`). `clockPunchId` = esa clave o uno generado. Perfil (people) → `work-sessions/punches`
  (idempotente por `clockPunchId`) → si 200, en UNA transacción: `clock_punches` con `id =
  clockPunchId` (`ON CONFLICT (id) DO NOTHING`) y, solo si la fila es nueva, `attendance.punched` en
  el Outbox. Una clave reutilizada para otra marcación (otro empleado o acción) → 422. El instante
  guardado/emitido es el OFICIAL de people (`clockInAt`; en la salida `postCloseCheckoutAt` o
  `clockOutAt`); `BREAK` y la reanudación (`CHECK_IN` en pausa) usan el `punchedAt` enviado (people lo acota a
  ±5 min). Mapeo: `TIMCLK0005`/`0010` → 409 `SSVCLK0002` (propaga `errors`), `TIMCLK0006` → 409
  `SSVCLK0003` (propaga `opensAt`), `TIMCLK0011` → 422 `SSVCLK0001`, `TIMCLK0012` → 403 `SSVCOM0003`,
  resto → 503. Respuesta `{ id, status, timestamp, message, sessionId }`.
- Estado (`clock-status.ts`, `deriveClockState`), MISMA función para `clock-status` y `profile`: sin
  jornada o `ABSENT` → `NOT_STARTED`; `COMPLETED`/`INCOMPLETE` → `CLOCKED_OUT`; `ACTIVE` →
  `CLOCKED_IN`, u `ON_BREAK` si people informa `onBreak: true` (contrato §3, «Pausa y reanudación»). Un
  `CHECK_IN` en pausa se pasa a people sin reglas propias: es una reanudación (200). people no devuelve
  el instante de la pausa ni de la reanudación: se guarda el `punchedAt` enviado.
- Turno y ventana de `clock-status` (`operational-day.ts`): el turno programado de la jornada vigente
  si coincide con una asignación de `active-shift`; si no, la ventana `[inicio −
  checkInWindowBeforeMinutes, min(fin + abandonAfterMinutes, apertura del turno siguiente))` que
  contiene `now`, la siguiente asignación de hoy/mañana o la última de hoy; sin turno hoy, día natural
  VET. Los parámetros llegan de people por `active-shift` (contrato antiguo → defaults de 01B + `warn`).
- Respuesta al aviso de fin de turno (`POST /me/shift-overruns/:sessionId/answer`, `{ answer:
  CONTINUE|END }`): `employeeId` resuelto en servidor; `TIMCLK0007` → 404 `SSVSHF0001`,
  `TIMCLK0008` → 409 `SSVSHF0002`. El BFF no escribe nada (people emite el evento).

## Horas extra excepcionales (GAP-044, Lote 4.4B2)

- Cliente `OvertimeClient` (`overtime-client.ts`) sobre el núcleo común `time-internal-http.ts`
  (compartido con `WorkSessionClient`): mismas cabeceras y misma pareja de claves (escritura en los dos
  POST, lectura en los tres GET), `X-Acting-User-Id` = userId del principal en todas.
- Rutas `/me`: `employeeId` resuelto SIEMPRE vía people (`/employees/me`); un `employeeId`,
  `supervisorId` o cualquier campo/parámetro no declarado → 422 `SSVCOM0001` sin llamar a people.
  `GET /me/overtime-balance` no admite parámetros. Del supervisor, el empleado solo ve `result` y
  `validatedAt` (D7: el BFF proyecta aunque people envíe más).
- Rutas `/team`: ningún filtro de supervisor ni de empleado viaja; people deriva el supervisor del
  actor (D11) y responde igual a una solicitud ajena o inexistente (403 `SSVOVT0010`). No se resuelve
  el perfil. `team:read` autoriza también el POST de validación porque people verifica la relación.
- Mapeo: `TIMOVT0001` → 422 `SSVOVT0001` (propaga `errors`), `TIMOVT0006` → 409 `SSVOVT0006`,
  `TIMOVT0008` → 422 `SSVOVT0008`, `TIMOVT0009` → 409 `SSVOVT0009`, `TIMOVT0010` → 403 `SSVOVT0010`,
  `TIMOVT0011` → 422 `SSVOVT0011`, `TIMCLK0012` → 403 `SSVCOM0003`; caída, código no previsto para la
  ruta o contrato roto → 503 `SSVSLF0002`. El alta de excepción con `Idempotency-Key` (→ `clientRequestId`, MD-6A I-5) se reintenta ante fallo transitorio (máx. 3 intentos, 8 s por intento); sin clave, un solo intento. La validación del supervisor NO se reintenta (no es idempotente).
- El alta responde 201; los listados, `meta` paginada `{ page, pageSize, total, totalPages }`.
- Sin avisos (4.4B3).

## Bóveda propia y evidencias (Lote 4.5A, contrato `lote-4.5a-contratos.md` §6)

- `DocumentsClient` con DOS claves (C7): lectura (`DOCUMENTS_INTERNAL_KEY_SELF_SERVICE_FILE`: contenido,
  bóveda, política) y escritura (`DOCUMENTS_UPLOAD_KEY_SELF_SERVICE_FILE` =
  `/run/secrets/documents_upload_key_self_service`: `evidence` y `evidence/verify`). Distintas (fail-fast).
- `/internal/:id/content` lleva SIEMPRE `x-employee-id`: el del principal (recibos, bóveda) o el dueño
  que confirma people (`evidence-access`) en las evidencias, que además piden `?kind=OVERTIME_EVIDENCE`
  (M-3: una evidencia nunca sirve un documento de otro kind). El `employeeId` nunca sale del cliente.
- `POST /me/evidence`: binario crudo con parser de paso directo SOLO en el ámbito de esa ruta
  (`bodyLimit` 25 MB documental); `Content-Length` > 25 MB → 413 sin leer; contador que corta el reenvío
  a 25 MB; UN solo intento, sin `withTransientRetry` (plazo propio `DOCUMENTS_UPLOAD_TIMEOUT_MS`, 165 s
  por defecto). Cadena de plazos (guardian C-1): Traefik 180 s ≥ `requestTimeout` de Fastify 170 s ≥
  subida a documents 165 s ≥ documents 150 s.
  `X-File-Name` UTF-8 con `%`, validado tras decodificar con el `FILENAME_PATTERN` de documents. Mapeo:
  413 → `SSVDOC0009`, 415 → `SSVDOC0010` (con `errors`), 422 → `SSVCOM0001`, 429 → `SSVCOM0007`, resto → 503.
- Alta de excepción con `evidenceDocumentIds` (0–5, sin repetir): `verify` previo; inválidas → 422
  `SSVOVT0013` (un detalle por id) sin llamar a people; `TIMOVT0007` → 422 `SSVOVT0007`.
- `evidence-access`: `TIMOVT0002` 404 → 404 `SSVDOC0001`, `TIMCLK0012` → 403 `SSVCOM0003`, `TIMOVT0010`
  → 403 `SSVOVT0010`; resto → 503. Documento ajeno/inexistente en documents → 404 `SSVDOC0001`.
- Limitadores por usuario (`createRateLimit`, además del global por IP): 20 subidas/min y 60
  descargas/min.

## Documentos recibidos por distribución (Lote 8.3B, brief común § 6.7 y § 7)

- Claves (D-8.3-9): LECTURA para `GET …/deliveries` y `GET …/deliveries/:id/content`; ESCRITURA
  (`documents_upload_key_self_service`) SOLO para `POST …/open` y `POST …/acknowledge`. El test
  `tests/unit/documents-client-headers.test.ts` fija la clave de cada llamada del cliente.
- El empleado viaja en la RUTA interna (`/internal/employees/:employeeId/deliveries…`), resuelto del
  perfil de people; nunca del cliente (query o cuerpo con campos → 422 `SSVCOM0001`).
- `open` fija `read_at` (C2-10) y debe preceder al contenido: el contenido sin abrir → 409 `SSVDOC0003`.
  `acknowledge` sin acuse exigido o sin abrir → 409 `SSVDOC0004` (no se distinguen). Entrega ajena,
  inexistente o no visible (404 o 410 de documents) → 404 `SSVDOC0002`. Resto → 503 `SSVSLF0002`.
- `open` y `acknowledge` son idempotentes en documents: se reintentan ante fallo transitorio como las
  lecturas. Son acciones SIN cuerpo (`BODYLESS_ACTIONS` del test de deriva). El contenido va en stream
  por la misma tubería que `openContent` (`streamContent`), con el cupo de 60 descargas/min; `open` y
  `acknowledge` comparten un cupo propio de 30/min por usuario.
- Título, mensaje y `fileName` de una entrega NUNCA se registran (logs solo con `deliveryId`, status y
  el NOMBRE del campo roto del contrato).

## Firma electrónica del portal (Lote 8.4A, brief común § 2.3 y § 2.6)

- Rutas `/me/signatures…` ESPEJO de las internas `/api/v1/documents/internal/signatures…`: cuerpos y
  respuestas en **snake_case** (como todo el contrato de firma), no en el camelCase del resto del BFF.
- Cabeceras hacia documents: las de siempre + `x-employee-id` (perfil de people) + **`x-user-id`**
  (`userId` del principal verificado; nunca del cliente) + `x-client-ip` (`request.ip`, solo si
  `net.isIP` la reconoce) y `x-client-ua` (`user-agent` recortado a 256; se omite si está vacío, mal
  formado o con `\p{Cc}`). Una cabecera omitida = NULL en la evidencia (C-8), nunca un rechazo.
- Claves: LECTURA en bandeja, detalle, `content` y `final/content`; ESCRITURA
  (`documents_upload_key_self_service`) en `open`, `step-up`, `sign`, `approve` y `decline`. Lo fija
  `tests/unit/documents-client-headers.test.ts`.
- Reintento transitorio solo en lecturas y `open` (idempotente). `step-up`, `sign`, `approve` y
  `decline`: UN solo intento (el reto consume cupo y el código se consume en identity).
- Errores: los rechazos de documents se propagan con su **MISMO código `DOCSIG…` y status** (única
  excepción al formato `SSV…` del catálogo, sección SIG). Solo los previstos para cada ruta
  (`SIGNATURE_ERRORS` de `documents-client.ts`, por par exacto código + status); `errors` solo se
  propaga (saneado) en `DOCSIG0017` (`attempts_left`) y `DOCSIG0018` (`locked_until`). Código no
  previsto, status distinto, 401/403 de clave, caída o contrato roto → 503 `SSVSLF0002`.
- Validación (mensajes fijos, sin repetir el valor): `code` `^[0-9]{6}$`; `challenge_id` uuid;
  `typed_name` recortado, 1–200, bien formado (sin surrogates sueltos) y sin `\p{Cc}`; `reason_code`
  del catálogo `CONTENT_DISAGREEMENT | WRONG_RECIPIENT | NEEDS_CHANGES | OTHER`; `comment` opcional,
  recortado (vacío = sin comentario), ≤ 500, bien formado, sin controles salvo saltos de línea. `open` y
  `step-up` no llevan cuerpo (`BODYLESS_ACTIONS`). `scope` `pending` (defecto) | `history`; `cursor`
  base64url ≤ 512.
- Respuesta: vista del firmante (`signer_id`, `request_id`, `title`, `message`, `role`, `status`,
  `request_status`, `routing`, `routing_order`, `expires_at`, `viewed_at`, `acted_at`,
  `decline_reason_code`, `created_at`, `completed_at`); cualquier otro campo de documents (hashes, IP,
  UA, nombre tecleado) se descarta. Bandeja `{ items, next_cursor }`; step-up 201 `{ challenge_id,
  method, expires_at }`. Cada acción exige su efecto (open → `viewed_at`; sign → `SIGNED`; approve →
  `APPROVED`; decline → `DECLINED` con motivo); si no, contrato roto.
- Limitadores por usuario: step-up 5/15 min; sign + approve + decline 10/min (común); open + content +
  final/content 30/min (común). Las descargas usan la misma tubería de stream que las entregas.
- Nunca se registran título, mensaje, nombre tecleado, comentario ni código OTP
  (`tests/http/my-signatures.test.ts`).

## Tareas de procesos del portal (Lote 8.5A, brief común § 4.2 y § 4.3)

- Rutas en `tasks-portal.routes.ts` (controller `TasksPortalController`): «Mis tareas» (`GET /me/tasks`,
  `POST /me/tasks/:taskId/complete`, ambas `self_service:read`, como las demás acciones del empleado
  sobre lo que le llega) y «Mi equipo» (`GET /me/team-tasks`, `team:read`). Respuestas camelCase con el
  envelope del repo; las lecturas con `Cache-Control: private, no-store`.
- El `employeeId` (y el `managerEmployeeId` de «Mi equipo») sale SIEMPRE de `/employees/me` con el
  token del usuario; nunca del cliente: cualquier parámetro de query o campo no declarado del cuerpo
  (p. ej. `employeeId`, `slotId`) → 422 `SSVCOM0001` sin llamar a people. La visibilidad (§ 3.4: el
  sujeto nunca ve un offboarding; supervisor solo de reportes directos; sin títulos ajenos en «Mi
  equipo») es SOLO de people.
- Canal: `PeopleInternalClient` (sin token, `x-service-name` + `x-internal-api-key` + `x-tenant-id`).
  Lecturas con la clave de LECTURA (`timeReadKey`) y reintento transitorio; completar con la clave de
  ESCRITURA de la jornada (`timeWriteKey`, secreto `people_internal_write_key_self_service`), cuerpo
  `{ employeeId, note? }` y UN solo intento (no idempotente: el reintento devolvería 409 por la propia
  primera llamada). 0 secretos nuevos. Lo fija `tests/unit/people-internal-client.test.ts`.
- `note`: opcional, recortada (vacía o null = sin nota, no viaja), ≤ 500, bien formada y sin
  caracteres de control salvo saltos de línea; mensaje de validación fijo.
- Esquema ESTRICTO de las respuestas de people (enums, UUID, fechas `AAAA-MM-DD`, `progressPercent`
  0–100, `taskId` devuelto = el pedido): una fila fuera de contrato → 503 `SSVSLF0002`. Campos de más
  no se reenvían.
- Errores (EXCEPCIÓN al formato `SSV…`, sección PRC del catálogo, como SIG): un rechazo 404/409/422 de
  people con código de DOMINIO `PPL…` se propaga con su MISMO código y status (`PPLPRC0002` 404 tarea
  inexistente o no asignada, `PPLPRC0008` 409 transición inválida; otros códigos de dominio, con un
  mensaje genérico del BFF). Nunca se copia el `message` ni los `errors` de people. `PPLCOM0001` 422 →
  `SSVCOM0001`. 401/403 (clave), 404 `PPLCOM0006` (ruta inexistente: despliegue desalineado), otros
  `PPLCOM…`, 5xx, red, timeout o contrato roto → 503 `SSVSLF0002`.
- Nunca se registran título, descripción, nota ni nombres (`tests/http/my-tasks.test.ts`); el log de
  fallo lleva paso, status y el NOMBRE del campo roto o el código de people.

### Tareas tipadas (Lote 8.5B, brief común § 4.2 y § 4.3)

- `GET /me/tasks`: cada tarea lleva `taskKind` (`MANUAL | SIGNATURE | DELIVERY | FILL_FIELD`) y SIEMPRE
  `customField` y `linked` (a `null` si no aplican). Parser ESTRICTO (`parseSelfTask`): `taskKind`
  del enum; AUSENTE se trata como `MANUAL` (guardian B-5: compatibilidad con un people anterior a 8.5B
  durante el despliegue; presente fuera del enum, incluido `null`, → 503); `customField` obligatorio en `FILL_FIELD` (`definitionId` UUID, `key` no
  vacía, `label`, `type` del enum de 8.1, `required` booleano, `options` `[{value, label}]` ≤ 100,
  ≥ 1 en `SELECT`/`MULTI_SELECT` y vacía en el resto; `null` de people se normaliza a `[]`) y ausente
  o `null` en los demás tipos; `linked` booleano obligatorio en `SIGNATURE`/`DELIVERY` y ausente o
  `null` en los demás. Cualquier desviación → 503 `SSVSLF0002`. `status` sigue cerrado a
  `OPEN | COMPLETED | CANCELLED`: `LINK_FAILED` es un subestado de people y NUNCA llega como estado.
- `PUT /me/tasks/:taskId/custom-field` `{ value }` (`self_service:read`): `employeeId` de
  `/employees/me`; cliente `fillSelfTaskCustomField` → `PUT internal/self-tasks/:taskId/custom-field`
  `{ employeeId, value }` con la clave de ESCRITURA (`writeApiKey`) y UN solo intento (ni 429/500 ni
  502/503/504 ni timeout se reintentan → 503 `SSVSLF0002`). `value`: texto (≤ 2000, bien formado, sin
  controles salvo saltos de línea), número finito, booleano o lista ≤ 50 de valores de opción no
  vacíos ≤ 64; son las ENVOLVENTES de people: el tipo concreto, las opciones y `required` los decide
  people. **`null` o ausente → 422 `SSVCOM0001` en el BFF sin llamar a people** (no se gasta una
  escritura ni cupo del cubo `svc:self-service` en un cuerpo que se sabe inválido; `PPLPRC0013` de
  people queda como defensa en profundidad y, si llegara, se propaga). Errores propagados con su
  código y mensaje del BFF: 404 `PPLPRC0002`, 409 `PPLPRC0012`, 422 `PPLPRC0013`, 422 `PPLCFD0007`
  (y cualquier otro código de dominio 404/409/422 con mensaje genérico).
- Limitadores de la ruta: el de acción `task-field-fill` (30/min por usuario,
  `TASK_FIELD_FILLS_PER_MINUTE`, molde de `signatures-portal.routes.ts`; cuenta también los 422) +
  el general del portal de MD-11 (`portal-user-rate-limit.ts`, por `onRoute`) + el global por IP.
- El valor del campo NUNCA se registra ni se repite en errores (mensajes de validación fijos;
  `tests/http/my-tasks.test.ts` y `tests/unit/people-internal-client.test.ts` lo vigilan).
- `POST /me/tasks/:taskId/complete` no cambia (BJ-318 sigue abierta): people responde 404
  `PPLPRC0002` a cualquier tarea no `MANUAL` y el BFF lo propaga.

## Encuestas eNPS anónimas (GAP-048, Lote 4.6B, contrato `lote-4.6-paso0-contratos.md` B5/B8)

- `TalentClient` (`shared/infrastructure/http/talent-client.ts`) con DOS claves per-caller distintas
  (fail-fast si coinciden): lectura `TALENT_INTERNAL_READ_KEY_FILE` (`/run/secrets/talent_internal_key_self_service`,
  `enps/pending`) y escritura `TALENT_INTERNAL_WRITE_KEY_FILE` (`/run/secrets/talent_internal_write_key_self_service`,
  `enps/campaigns/:id/responses`). URL `TALENT_INTERNAL_URL` (`http://talent-api:3010`).
- Cabeceras `x-service-name: self-service`, `x-internal-api-key`, `x-tenant-id` y **`x-employee-id`**: el
  empleado (resuelto por people) viaja SOLO en cabecera, nunca en la URL ni en la query (C-69).
- `pending` reintenta ante fallo transitorio; 404 `TALENP0006` (empleado no `ACTIVE`) → `{ campaigns: [] }`.
- `responses`: UN solo `fetch`, sin `withTransientRetry` (C-73); timeout/red/5xx → 503 `SSVSLF0002`.
  Mapeo por par exacto (status, código de talent): 409 `TALENP0005` → `SSVENP0001` («Ya respondiste esta
  encuesta.»), 404 `TALENP0001`/`TALENP0006` → `SSVENP0002`, 422 `TALENP0004` → `SSVENP0003`; resto (401
  `TALSVC0001`, 422 `TALCOM0001`, 400 `TALCOM0008`, 5xx…) → 503.
- DTO: `score` entero 0–10; `comment` opcional, recortado, vacío/null = sin comentario, ≤ 500. Mensajes de
  validación fijos (no repiten el valor).
- Anonimato (D-5, C-69): ningún log, `details`, evento ni métrica lleva el `employeeId`, el `score` ni el
  `comment`; el log `request` solo lleva método, URL, estado y duración. Lo vigila `tests/http/my-enps.test.ts`.

## OpenAPI (DEC-16 = A, modo transitorio)

- Las rutas nuevas o modificadas declaran `schema` con `routeSchema()`
  (`shared/infrastructure/http/openapi/route-schema.ts`), generado de los DTO class-validator con
  `class-validator-jsonschema`, con `operationId`, `tags`, `security` y `x-permission` (clave real de
  `requirePermission`, `public` o `internal`; las internas con `x-internal: true`).
- Los esquemas son SOLO documentación: validador y serializador de Fastify desactivados;
  class-validator sigue dando el 422.
- `tests/contract/openapi-drift.test.ts` + `openapi-allowlist.json` (solo crece; el Lote 6.1 pasa a
  modo `strict`).
- Cada fichaje NUEVO se inserta y encola el evento `attendance.punched` en el **MISMO COMMIT**
  (Transactional Outbox); un reintento con el mismo `clockPunchId` no reencola. Desde el 4.4B1 la
  jornada la registra people de forma síncrona; `clock_punches` queda como log propio del portal.

## Invariantes heredados (plantilla)

- **RLS por tenant** en `clock_punches`; el `tenant_id` sale SIEMPRE del principal, nunca de un header
  del cliente. `withTenant` fija `app.tenant_id` local a la transacción (`set_config(..., true)`).
- **Default-deny de privilegios**: `APP_TABLE_PRIVILEGES` declara tabla por tabla y la migración
  verifica el resultado efectivo contra el catálogo (aborta si no coincide). El schema lo crea infra
  (`01_schemas.sql`), no la migración.
- **Outbox publish-only**: `OutboxPublisherWorker` (ROLE=worker) publica a `self_service.events`; un
  advisory lock por base de datos garantiza una sola réplica publicando. `self_service` NO consume
  ningún evento (sin consumidor, sin `processed_events`).
- Secrets como Docker secrets (rutas en env), nunca como variables de entorno con el valor.
