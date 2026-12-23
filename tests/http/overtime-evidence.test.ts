/**
 * Lote 4.5A §6 — evidencias de horas extra en el portal, sobre el ensamblado real de Fastify con
 * dobles por red:
 *   - `POST /me/evidence`: cuerpo binario crudo reenviado en stream a documents (clave de ESCRITURA,
 *     `x-employee-id` del principal, UN solo intento), mapeos 413/415/422/429/503 y limitador por usuario;
 *   - `POST /me/overtime-exceptions` con `evidenceDocumentIds`: `verify` previo y `TIMOVT0007`;
 *   - descargas `GET /me/overtime-requests/:id/evidence/:documentId` y `/team/…`: people confirma el
 *     acceso (`evidence-access`) y el contenido llega con `x-employee-id` = el dueño;
 *   - M16 (MD-5 § 9.2, C-8): la descarga `TEAM` encola `overtime_request.evidence_accessed` en el Outbox
 *     del BFF (payload exacto); `SELF` no emite; si el registro falla, fail-closed con 503 `SSVCOM0014`,
 *     la descarga se aborta aguas arriba sin servir bytes y sin contar como `client_closed`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  API,
  buildHarness,
  createdData,
  okData,
  pagedData,
  peopleError,
  RawTextBody,
  TEST_DOCUMENTS_UPLOAD_KEY,
  TEST_SERVICE_KEY,
  TEST_TIME_WRITE_KEY,
  type Harness,
} from "../support/http-harness";
import { balanceJson, ownItemJson, teamItemJson } from "../support/overtime-fixtures";
import { METRICS_ROUTE } from "../../src/shared/infrastructure/http/metrics";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const SUBORDINATE = randomUUID();
const USER = randomUUID();
const TOKEN = "token-evidencia";
const TOKEN_READ_ONLY = "token-solo-lectura";
const REQUEST_ID = randomUUID();
const EVIDENCE_A = randomUUID();
const EVIDENCE_B = randomUUID();
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("resto de la imagen"),
]);
const FILE_NAME = encodeURIComponent("Captura del ticket #42 (año 2026).png");

const VALID_EXCEPTION = {
  startAt: "2026-11-22T18:00:00-04:00",
  endAt: "2026-11-22T20:00:00-04:00",
  justification: "Cierre del incidente del enlace troncal fuera de turno.",
};

let tokenSeq = 0;
/** Token nuevo del MISMO empleado con otro userId: cupo propio del limitador por usuario. */
const freshToken = (permissions = ["self_service:read", "self_service:punch", "team:read"]) => {
  tokenSeq += 1;
  const token = `token-evidencia-${String(tokenSeq)}`;
  const userId = randomUUID();
  h.upstream.principals.set(token, { userId, tenantId: TENANT, permissions });
  h.upstream.employees.set(token, { employeeId: EMPLOYEE, userId, fullName: "Ana Pérez" });
  return token;
};

const upload = (
  payload: Buffer,
  headers: Record<string, string> = {},
  token: string = freshToken(),
) =>
  h.app.inject({
    method: "POST",
    url: `${API}/me/evidence`,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "image/png",
      "x-file-name": FILE_NAME,
      ...headers,
    },
    payload,
  });

const submit = (
  payload: Record<string, unknown>,
  token = TOKEN,
  extraHeaders: Record<string, string> = {},
) =>
  h.app.inject({
    method: "POST",
    url: `${API}/me/overtime-exceptions`,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    payload,
  });

const get = (path: string, token = TOKEN) =>
  h.app.inject({
    method: "GET",
    url: `${API}${path}`,
    headers: { authorization: `Bearer ${token}` },
  });

const documentsError = (status: number, code: string, errors: unknown[] = []) => ({
  status,
  body: {
    success: false,
    statusCode: status,
    code,
    message: "error de documents",
    data: null,
    errors,
  },
});

before(async () => {
  h = await buildHarness();
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch", "team:read"],
  });
  h.upstream.principals.set(TOKEN_READ_ONLY, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  for (const token of [TOKEN, TOKEN_READ_ONLY]) {
    h.upstream.employees.set(token, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
  }
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  h.uow.reset();
  h.upstream.peopleStatus = null;
  h.upstream.documentsApiCalls.length = 0;
  h.upstream.documentsCalls.length = 0;
  h.upstream.overtimeCalls.length = 0;
  h.upstream.documentsApi.evidence = createdData({
    documentId: EVIDENCE_A,
    sizeBytes: PNG.length,
    detectedType: "png",
  });
  h.upstream.documentsApi.verify = (body) =>
    okData({ valid: body.documentIds as string[], invalid: [] });
  h.upstream.overtime.submit = createdData({
    id: REQUEST_ID,
    status: "PENDING_SUPERVISOR_VALIDATION",
    requestedMinutes: 120,
    exceededLimits: ["DAILY"],
    supervisorValidation: null,
  });
  h.upstream.evidenceAccess = (_requestId, query) =>
    okData({ employeeId: query.scope === "TEAM" ? SUBORDINATE : query.actorEmployeeId });
  h.upstream.documents.clear();
  h.upstream.documents.set(EVIDENCE_A, {
    status: 200,
    pdf: PNG,
    owner: EMPLOYEE,
    kind: "OVERTIME_EVIDENCE",
    headers: { "content-type": "image/png", "content-disposition": "attachment" },
  });
  h.upstream.documents.set(EVIDENCE_B, {
    status: 200,
    pdf: PNG,
    owner: SUBORDINATE,
    kind: "OVERTIME_EVIDENCE",
  });
});

// ───────────────────────────── POST /me/evidence ─────────────────────────────

test("subida 201: bytes intactos en stream, clave de ESCRITURA, x-employee-id del principal (nunca del cliente)", async () => {
  const res = await upload(PNG, {
    "content-type": "Image/PNG; charset=binary",
    "x-employee-id": SUBORDINATE,
  });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.json().data, {
    documentId: EVIDENCE_A,
    sizeBytes: PNG.length,
    detectedType: "png",
  });
  assert.equal(h.upstream.documentsApiCalls.length, 1);
  const [call] = h.upstream.documentsApiCalls;
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/api/v1/documents/internal/evidence");
  assert.deepEqual(call.body, PNG, "el binario llega tal cual");
  assert.equal(call.apiKey, TEST_DOCUMENTS_UPLOAD_KEY);
  assert.equal(call.serviceName, "self-service");
  assert.equal(call.tenantId, TENANT);
  assert.equal(call.employeeId, EMPLOYEE, "el x-employee-id del cliente se ignora");
  assert.equal(call.fileName, FILE_NAME, "X-File-Name viaja codificada con %");
  assert.equal(call.contentType, "image/png");
  assert.equal(call.contentLength, String(PNG.length));
  assert.equal(call.authorization, undefined, "el token del usuario no viaja a documents");
});

test("subida: 413/415 con los errors de documents, 422 → SSVCOM0001, 429 → SSVCOM0007; UN solo intento", async () => {
  const cases: [ReturnType<typeof documentsError>, number, string, unknown[]][] = [
    [
      documentsError(413, "DOCCOM0009", [{ field: "max_size_mb", issue: "10" }]),
      413,
      "SSVDOC0009",
      [{ field: "max_size_mb", issue: "10" }],
    ],
    [
      documentsError(415, "DOCCOM0010", [{ field: "allowed_extensions", issue: ".pdf,.png" }]),
      415,
      "SSVDOC0010",
      [{ field: "allowed_extensions", issue: ".pdf,.png" }],
    ],
    [
      documentsError(422, "DOCCOM0001", [{ field: "x-file-name", issue: "inválido" }]),
      422,
      "SSVCOM0001",
      [{ field: "x-file-name", issue: "inválido" }],
    ],
    // BJ-326: solo la cuota del empleado (`field: "evidence"`) o su subida en vuelo (`field: "upload"`).
    [
      documentsError(429, "DOCCOM0007", [{ field: "evidence", issue: "máximo 30 evidencias" }]),
      429,
      "SSVCOM0007",
      [],
    ],
    [
      documentsError(429, "DOCCOM0007", [{ field: "upload", issue: "ya hay una subida en curso" }]),
      429,
      "SSVCOM0007",
      [],
    ],
  ];
  for (const [response, status, code, errors] of cases) {
    h.upstream.documentsApiCalls.length = 0;
    h.upstream.documentsApi.evidence = response;
    const res = await upload(PNG);
    assert.equal(res.statusCode, status, code);
    assert.equal(res.json().code, code);
    assert.deepEqual(res.json().errors, errors);
    assert.equal(h.upstream.documentsApiCalls.length, 1);
  }
});

test("BJ-326: un 429 de documents que NO es la cuota del empleado → 503 SSVSLF0002, UN solo intento", async () => {
  const cases: { status: number; body: unknown }[] = [
    // Limitador global o interno `internal:<ip>` de documents: mismo código, sin `errors`.
    documentsError(429, "DOCCOM0007"),
    // `field` ajeno a la cuota.
    documentsError(429, "DOCCOM0007", [{ field: "x-file-name", issue: "x" }]),
    // `field` de cuota pero con otro código.
    documentsError(429, "DOCCOM9999", [{ field: "evidence", issue: "x" }]),
    // `errors` que no es array, entradas no objeto, cuerpo JSON que no es objeto y cuerpo vacío.
    { status: 429, body: { success: false, code: "DOCCOM0007", errors: { field: "evidence" } } },
    { status: 429, body: { success: false, code: "DOCCOM0007", errors: ["evidence", null] } },
    // Cuerpo JSON que es un string, y texto crudo que no es JSON (`safeJson` → null).
    { status: 429, body: "Too Many Requests" },
    { status: 429, body: new RawTextBody("<html>429 Too Many Requests</html>") },
    { status: 429, body: undefined },
  ];
  for (const response of cases) {
    h.upstream.documentsApiCalls.length = 0;
    h.upstream.documentsApi.evidence = response;
    const res = await upload(PNG);
    assert.equal(res.statusCode, 503, JSON.stringify(response.body ?? null).slice(0, 100));
    assert.equal(res.json().code, "SSVSLF0002");
    assert.equal(h.upstream.documentsApiCalls.length, 1, "un solo intento (sin reintento)");
  }
});

test("subida: 503 fail-closed SIN reintento (el stream no se repite): caída, clave rechazada o contrato roto", async () => {
  const cases = [
    { status: 503, body: { success: false } },
    { status: 500, body: { success: false } },
    documentsError(401, "DOCCOM0002"),
    documentsError(409, "DOCDOC0002"),
    okData({ documentId: EVIDENCE_A, sizeBytes: 1, detectedType: "png" }),
    createdData({ documentId: EVIDENCE_A, sizeBytes: 1, detectedType: "svg" }),
    createdData({ documentId: "no-uuid", sizeBytes: 1, detectedType: "png" }),
  ];
  for (const response of cases) {
    h.upstream.documentsApiCalls.length = 0;
    h.upstream.documentsApi.evidence = response;
    const res = await upload(PNG);
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 100));
    assert.equal(res.json().code, "SSVSLF0002");
    assert.equal(h.upstream.documentsApiCalls.length, 1, "un solo intento");
  }
});

test("subida rechazada ANTES de llamar a documents: tamaño, tipo, nombre, codificación y permiso", async () => {
  const tooBig = await upload(PNG, { "content-length": String(25 * 1024 * 1024 + 1) });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.json().code, "SSVDOC0009");
  assert.deepEqual(tooBig.json().errors, [{ field: "max_size_mb", issue: "25" }]);

  const cases: [Record<string, string>, number, string][] = [
    // Sin media type o ilegible, el propio Fastify rechaza antes de la ruta (415 genérico del catálogo).
    [{ "content-type": "" }, 415, "SSVCOM0010"],
    [{ "content-type": "no-es-un-media-type" }, 415, "SSVCOM0010"],
    [{ "content-encoding": "gzip" }, 415, "SSVCOM0010"],
    [{ "x-file-name": "" }, 422, "SSVCOM0001"],
    [{ "x-file-name": "%E0%A4%A" }, 422, "SSVCOM0001"],
    [{ "x-file-name": encodeURIComponent("../etc/passwd") }, 422, "SSVCOM0001"],
    [{ "x-file-name": encodeURIComponent("a\u0007b.png") }, 422, "SSVCOM0001"],
    [{ "x-file-name": encodeURIComponent("x".repeat(256)) }, 422, "SSVCOM0001"],
  ];
  for (const [headers, status, code] of cases) {
    const res = await upload(PNG, headers);
    assert.equal(res.statusCode, status, JSON.stringify(headers));
    assert.equal(res.json().code, code, JSON.stringify(headers));
  }
  const withoutName = await h.app.inject({
    method: "POST",
    url: `${API}/me/evidence`,
    headers: { authorization: `Bearer ${freshToken()}`, "content-type": "image/png" },
    payload: PNG,
  });
  assert.equal(withoutName.statusCode, 422);
  const forbidden = await upload(PNG, {}, TOKEN_READ_ONLY);
  assert.equal(forbidden.statusCode, 403);
  h.upstream.peopleStatus = 404;
  const unlinked = await upload(PNG);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

test("BJ-079: X-File-Name con bidi, invisibles o DEL → 422 sin llamar a documents; ZWJ/ZWNJ y acentos pasan", async () => {
  const rejected = [
    // U+202E (RIGHT-TO-LEFT OVERRIDE), el caso de evidencia del diseño.
    "%E2%80%AE",
    encodeURIComponent("factura\u202Egnp.exe"),
    encodeURIComponent("a\u200Bb.png"),
    encodeURIComponent("a\u2066b\u2069.png"),
    encodeURIComponent("\uFEFFa.png"),
    encodeURIComponent("a\u2028b.png"),
    encodeURIComponent("a\u007Fb.png"),
    encodeURIComponent("a\u0085b.png"),
    encodeURIComponent("a\u{E0041}b.png"),
  ];
  for (const name of rejected) {
    const res = await upload(PNG, { "x-file-name": name });
    assert.equal(res.statusCode, 422, name);
    assert.equal(res.json().code, "SSVCOM0001", name);
    assert.equal(res.json().errors[0].field, "x-file-name", name);
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);

  for (const name of [
    "Recibo de pensión – ñandú.png",
    "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645.png",
    "familia \u{1F468}\u200D\u{1F469}\u200D\u{1F467}.png",
  ]) {
    const res = await upload(PNG, { "x-file-name": encodeURIComponent(name) });
    assert.equal(res.statusCode, 201, name);
  }
  assert.equal(h.upstream.documentsApiCalls.length, 3);
});

test("C8: 20 subidas por minuto y usuario; la 21.ª → 429 SSVCOM0007; otro usuario no se ve afectado", async () => {
  const token = freshToken();
  for (let i = 0; i < 20; i += 1) {
    // Rechazadas en el controller (422, sin nombre) tras pasar el limitador: cuentan igual.
    const res = await upload(PNG, { "x-file-name": "" }, token);
    assert.equal(res.statusCode, 422, `intento ${String(i + 1)}`);
  }
  const limited = await upload(PNG, {}, token);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "SSVCOM0007");
  assert.ok(limited.headers["retry-after"] !== undefined);
  const other = await upload(PNG);
  assert.equal(other.statusCode, 201);
  assert.equal(h.upstream.documentsApiCalls.length, 1);
});

// ───────────────────────────── POST /me/overtime-exceptions con evidencias ─────────────────────────────

test("alta con evidencias: verify (clave de ESCRITURA, employeeId del servidor) y los ids viajan a people", async () => {
  const res = await submit({
    ...VALID_EXCEPTION,
    evidenceDocumentIds: [EVIDENCE_A.toUpperCase(), EVIDENCE_B],
  });
  assert.equal(res.statusCode, 201);
  assert.equal(h.upstream.documentsApiCalls.length, 1);
  const [verify] = h.upstream.documentsApiCalls;
  assert.equal(verify.path, "/api/v1/documents/internal/evidence/verify");
  assert.equal(verify.apiKey, TEST_DOCUMENTS_UPLOAD_KEY);
  assert.equal(verify.tenantId, TENANT);
  assert.deepEqual(JSON.parse(verify.body.toString("utf8")), {
    employeeId: EMPLOYEE,
    documentIds: [EVIDENCE_A, EVIDENCE_B],
  });
  const [call] = h.upstream.overtimeCalls;
  assert.equal(call.apiKey, TEST_TIME_WRITE_KEY);
  assert.deepEqual(call.body?.evidenceDocumentIds, [EVIDENCE_A, EVIDENCE_B]);
});

test("alta: alguna evidencia inválida → 422 SSVOVT0013 con un detalle por id y people no se llama", async () => {
  h.upstream.documentsApi.verify = okData({ valid: [EVIDENCE_A], invalid: [EVIDENCE_B] });
  const res = await submit({ ...VALID_EXCEPTION, evidenceDocumentIds: [EVIDENCE_A, EVIDENCE_B] });
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVOVT0013");
  assert.deepEqual(res.json().errors, [{ field: "evidenceDocumentIds", issue: EVIDENCE_B }]);
  assert.equal(h.upstream.overtimeCalls.length, 0);
});

test("alta: verify caído o con contrato roto → 503 y people no se llama", async () => {
  for (const response of [
    { status: 503, body: { success: false } },
    okData({ valid: [EVIDENCE_A], invalid: [] }),
    okData({ valid: [EVIDENCE_A, EVIDENCE_B, randomUUID()], invalid: [] }),
    okData({ valid: [EVIDENCE_A, EVIDENCE_B], invalid: [EVIDENCE_B] }),
  ]) {
    h.upstream.documentsApi.verify = response;
    const res = await submit({ ...VALID_EXCEPTION, evidenceDocumentIds: [EVIDENCE_A, EVIDENCE_B] });
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 100));
    assert.equal(res.json().code, "SSVSLF0002");
  }
  assert.equal(h.upstream.overtimeCalls.length, 0);
});

test("alta: TIMOVT0007 → 422 SSVOVT0007; sin evidencias no se llama a verify", async () => {
  h.upstream.overtime.submit = peopleError(422, "TIMOVT0007", [
    { field: "evidenceDocumentIds", issue: "obligatoria" },
  ]);
  const res = await submit(VALID_EXCEPTION);
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVOVT0007");
  assert.equal(h.upstream.documentsApiCalls.length, 0);
  assert.deepEqual(h.upstream.overtimeCalls[0].body?.evidenceDocumentIds, []);
});

test("alta: más de 5, repetidos (sin distinguir mayúsculas), no uuid o employeeId → 422 sin llamar a nadie", async () => {
  const ids = Array.from({ length: 6 }, () => randomUUID());
  for (const extra of [
    { evidenceDocumentIds: ids },
    { evidenceDocumentIds: [EVIDENCE_A, EVIDENCE_A.toUpperCase()] },
    { evidenceDocumentIds: ["no-uuid"] },
    { evidenceDocumentIds: EVIDENCE_A },
    { evidenceDocumentIds: [EVIDENCE_A], employeeId: SUBORDINATE },
  ]) {
    const res = await submit({ ...VALID_EXCEPTION, ...extra });
    assert.equal(res.statusCode, 422, JSON.stringify(extra).slice(0, 100));
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
  assert.equal(h.upstream.overtimeCalls.length, 0);
});

// ───────────────────────────── Campos de evidencia en lecturas (enmienda) ─────────────────────────────

test("lecturas: evidenceDocumentIds en la lista propia y en la bandeja; exceptionEvidenceRequired en el saldo", async () => {
  h.upstream.overtime.ownRequests = pagedData([ownItemJson({ evidenceDocumentIds: [EVIDENCE_A] })]);
  h.upstream.overtime.teamList = pagedData([teamItemJson({ evidenceDocumentIds: [EVIDENCE_B] })]);
  h.upstream.overtime.balance = okData(balanceJson({ exceptionEvidenceRequired: false }));
  assert.deepEqual((await get("/me/overtime-requests")).json().data[0].evidenceDocumentIds, [
    EVIDENCE_A,
  ]);
  assert.deepEqual((await get("/team/overtime-exceptions")).json().data[0].evidenceDocumentIds, [
    EVIDENCE_B,
  ]);
  assert.equal((await get("/me/overtime-balance")).json().data.exceptionEvidenceRequired, false);

  // Sin el campo (people antiguo) o con más de 5 → contrato roto, 503.
  h.upstream.overtime.ownRequests = pagedData([ownItemJson({ evidenceDocumentIds: undefined })]);
  assert.equal((await get("/me/overtime-requests")).statusCode, 503);
  h.upstream.overtime.teamList = pagedData([
    teamItemJson({ evidenceDocumentIds: Array.from({ length: 6 }, () => randomUUID()) }),
  ]);
  assert.equal((await get("/team/overtime-exceptions")).statusCode, 503);
  h.upstream.overtime.balance = okData(balanceJson({ exceptionEvidenceRequired: "sí" }));
  assert.equal((await get("/me/overtime-balance")).statusCode, 503);
});

test("I-5: reintento con clave tras fallo transitorio → verify UNA sola vez y las mismas evidencias viajan en ambos intentos", async () => {
  const key = randomUUID();
  const created = h.upstream.overtime.submit;
  h.upstream.overtime.submit = (_body, attempt) =>
    attempt === 0
      ? { status: 502, body: { success: false } }
      : (created as { status: number; body: unknown });
  const res = await submit(
    { ...VALID_EXCEPTION, evidenceDocumentIds: [EVIDENCE_A, EVIDENCE_B] },
    TOKEN,
    { "idempotency-key": key },
  );
  assert.equal(res.statusCode, 201);
  const verifies = h.upstream.documentsApiCalls.filter((call) =>
    call.path.endsWith("/evidence/verify"),
  );
  assert.equal(verifies.length, 1, "la verificación de evidencias no se repite en el reintento");
  assert.equal(h.upstream.documentsApiCalls.length, 1, "ninguna otra llamada a documents");
  const bodies = h.upstream.overtimeCalls
    .filter((call) => call.method === "POST")
    .map((call) => call.body ?? {});
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(body.clientRequestId, key);
    assert.deepEqual(body.evidenceDocumentIds, [EVIDENCE_A, EVIDENCE_B]);
  }
});

// ───────────────────────────── Descargas de evidencia ─────────────────────────────

test("SELF: people confirma con actor del servidor y X-Acting-User-Id; documents con x-employee-id = dueño", async () => {
  const res = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, PNG);
  assert.equal(res.headers["content-type"], "image/png");
  assert.equal(res.headers["content-disposition"], "attachment");
  assert.equal(res.headers["cache-control"], "private, no-store");

  const [access] = h.upstream.overtimeCalls;
  assert.equal(
    access.path,
    `/api/v1/time/internal/overtime-requests/${REQUEST_ID}/evidence-access`,
  );
  assert.deepEqual(access.query, {
    documentId: EVIDENCE_A,
    actorEmployeeId: EMPLOYEE,
    scope: "SELF",
  });
  assert.equal(access.apiKey, TEST_SERVICE_KEY);
  assert.equal(access.actingUserId, USER);
  assert.equal(access.tenantId, TENANT);
  assert.deepEqual(
    h.upstream.documentsCalls.map((call) => [call.documentId, call.employeeId, call.apiKey]),
    [[EVIDENCE_A, EMPLOYEE, TEST_SERVICE_KEY]],
  );
});

test("SELF: evidencia ajena o inexistente → 404 SSVDOC0001; actor ajeno → 403 SSVCOM0003; documents no se llama", async () => {
  const cases: [ReturnType<typeof peopleError>, number, string][] = [
    [peopleError(404, "TIMOVT0002"), 404, "SSVDOC0001"],
    [peopleError(403, "TIMCLK0012"), 403, "SSVCOM0003"],
  ];
  for (const [response, status, code] of cases) {
    h.upstream.evidenceAccess = response;
    const res = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_B}`);
    assert.equal(res.statusCode, status, code);
    assert.equal(res.json().code, code);
  }
  assert.equal(h.upstream.documentsCalls.length, 0);
});

test("SELF: people devuelve otro dueño, código no previsto o cae → 503 fail-closed y documents no se llama", async () => {
  for (const response of [
    okData({ employeeId: SUBORDINATE }),
    peopleError(404, "PPLEMP0001"),
    peopleError(409, "TIMOVT0009"),
    { status: 503, body: { success: false } },
  ]) {
    h.upstream.evidenceAccess = response;
    const res = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`);
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 100));
  }
  assert.equal(h.upstream.documentsCalls.length, 0);
});

test("TEAM: scope TEAM, actor = el supervisor del servidor; documents con x-employee-id = el subordinado", async () => {
  const res = await get(`/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, PNG);
  assert.deepEqual(h.upstream.overtimeCalls[0].query, {
    documentId: EVIDENCE_B,
    actorEmployeeId: EMPLOYEE,
    scope: "TEAM",
  });
  assert.deepEqual(
    h.upstream.documentsCalls.map((call) => call.employeeId),
    [SUBORDINATE],
  );
});

test("TEAM: no es su equipo → 403 SSVOVT0010; sin team:read → 403; query o ids inválidos → 422", async () => {
  h.upstream.evidenceAccess = peopleError(403, "TIMOVT0010");
  const denied = await get(`/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().code, "SSVOVT0010");
  const noTeam = await get(
    `/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`,
    TOKEN_READ_ONLY,
  );
  assert.equal(noTeam.statusCode, 403);
  assert.equal(noTeam.json().code, "SSVCOM0003");
  for (const path of [
    `/team/overtime-exceptions/no-uuid/evidence/${EVIDENCE_B}`,
    `/me/overtime-requests/${REQUEST_ID}/evidence/no-uuid`,
    `/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}?employeeId=${SUBORDINATE}`,
  ]) {
    const res = await get(path);
    assert.equal(res.statusCode, 422, path);
  }
  assert.equal(h.upstream.documentsCalls.length, 0);
});

test("descarga: documents no encuentra la evidencia del dueño → 404 SSVDOC0001; caído → 503", async () => {
  h.upstream.documents.delete(EVIDENCE_A);
  const missing = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, "SSVDOC0001");
  h.upstream.documents.set(EVIDENCE_A, { status: 503, kind: "OVERTIME_EVIDENCE" });
  const down = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`);
  assert.equal(down.statusCode, 503);
  assert.equal(down.json().code, "SSVSLF0002");
});

test("M-3: las descargas de evidencia piden ?kind=OVERTIME_EVIDENCE; un recibo propio con people confirmando → 404 SSVDOC0001", async () => {
  const payslipDocument = randomUUID();
  h.upstream.documents.set(payslipDocument, {
    status: 200,
    pdf: PNG,
    owner: EMPLOYEE,
    kind: "PAYSLIP",
  });
  // people (por error o por un id colado en evidence_document_ids) confirma el acceso.
  const own = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${payslipDocument}`);
  assert.equal(own.statusCode, 404);
  assert.equal(own.json().code, "SSVDOC0001");
  h.upstream.documents.set(payslipDocument, {
    status: 200,
    pdf: PNG,
    owner: SUBORDINATE,
    kind: "PAYSLIP",
  });
  const team = await get(`/team/overtime-exceptions/${REQUEST_ID}/evidence/${payslipDocument}`);
  assert.equal(team.statusCode, 404);
  assert.equal(team.json().code, "SSVDOC0001");

  const ok = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`);
  assert.equal(ok.statusCode, 200);
  assert.ok(
    h.upstream.documentsCalls.every((call) => call.kind === "OVERTIME_EVIDENCE"),
    "toda descarga de evidencia viaja con ?kind=OVERTIME_EVIDENCE",
  );
  assert.equal(h.upstream.documentsCalls.length, 3);
});

// ─────────────── M16: rastro WORM de la descarga de evidencias del equipo (MD-5) ───────────────

/** Valor actual de `self_service_document_stream_aborts_total{reason}`. */
const streamAborts = async (reason: string): Promise<number> => {
  const res = await h.app.inject({ method: "GET", url: METRICS_ROUTE });
  const line = res.body
    .split("\n")
    .find((row) => row.startsWith(`self_service_document_stream_aborts_total{reason="${reason}"}`));
  assert.ok(line !== undefined, `serie ${reason} ausente`);
  return Number(line.split(" ").pop());
};

/** `true` si la promesa se resuelve antes de `ms`. */
const settlesWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

test("M16 TEAM: encola UNA fila overtime_request.evidence_accessed con el payload snake_case exacto", async () => {
  const token = freshToken();
  const actorUserId = h.upstream.principals.get(token)?.userId;
  const res = await get(`/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`, token);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, PNG);

  assert.equal(h.uow.outbox.length, 1);
  const [row] = h.uow.outbox;
  assert.equal(row.aggregateType, "overtime_request");
  assert.equal(row.aggregateId, REQUEST_ID);
  assert.equal(row.eventType, "overtime_request.evidence_accessed");
  assert.equal(row.tenantId, TENANT);
  assert.deepEqual(Object.keys(row.payload), [
    "overtime_request_id",
    "document_id",
    "employee_id",
    "actor_user_id",
    "actor_employee_id",
    "accessed_at",
  ]);
  assert.deepEqual(row.payload, {
    overtime_request_id: REQUEST_ID,
    document_id: EVIDENCE_B,
    // El DUEÑO que devuelve people (el subordinado), no el actor.
    employee_id: SUBORDINATE,
    actor_user_id: actorUserId,
    actor_employee_id: EMPLOYEE,
    accessed_at: h.clock.now().toISOString(),
  });
});

test("M16 SELF: la descarga de una evidencia propia NO emite", async () => {
  const res = await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`, freshToken());
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, PNG);
  assert.equal(h.uow.outbox.length, 0);
});

test("M16 TEAM: 403 de people → no emite y documents no se llama; 404 de documents → no emite", async () => {
  h.upstream.evidenceAccess = peopleError(403, "TIMOVT0010");
  const denied = await get(
    `/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`,
    freshToken(),
  );
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().code, "SSVOVT0010");
  assert.equal(h.upstream.documentsCalls.length, 0);
  assert.equal(h.uow.outbox.length, 0);

  h.upstream.evidenceAccess = (_requestId, query) =>
    okData({ employeeId: query.scope === "TEAM" ? SUBORDINATE : query.actorEmployeeId });
  h.upstream.documents.delete(EVIDENCE_B);
  const missing = await get(
    `/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`,
    freshToken(),
  );
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, "SSVDOC0001");
  assert.equal(h.uow.outbox.length, 0);
});

for (const hang of [true, false]) {
  test(`M16 TEAM fail-closed (${hang ? "cuerpo en vuelo" : "cuerpo completo"}): el registro falla → 503 SSVCOM0014, sin bytes, stream abortado aguas arriba y sin contar client_closed`, async () => {
    h.upstream.documents.set(EVIDENCE_B, {
      status: 200,
      pdf: PNG,
      owner: SUBORDINATE,
      kind: "OVERTIME_EVIDENCE",
      hang,
    });
    h.uow.failCommitWith = new Error("conexión con PostgreSQL perdida");
    const clientClosedBefore = await streamAborts("client_closed");
    const idleBefore = await streamAborts("idle");
    const deadlineBefore = await streamAborts("deadline");

    const res = await get(
      `/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`,
      freshToken(),
    );

    assert.equal(res.statusCode, 503);
    assert.match(String(res.headers["content-type"]), /application\/json/);
    assert.equal(res.json().code, "SSVCOM0014");
    assert.notEqual(res.json().code, "SSVSLF0002");
    assert.equal(res.rawPayload.includes(PNG.subarray(0, 8)), false, "no se sirvió ningún byte");
    assert.equal(h.uow.outbox.length, 0);
    assert.equal(h.upstream.documentsCalls.length, 1, "documents sí se llamó (cabeceras 200)");
    if (hang) {
      assert.equal(
        await settlesWithin(h.upstream.documentsResponsesClosed.at(-1) ?? Promise.resolve(), 1_000),
        true,
        "el socket hacia documents sigue abierto: el stream no se abortó aguas arriba",
      );
    }
    assert.equal(await streamAborts("client_closed"), clientClosedBefore);
    assert.equal(await streamAborts("idle"), idleBefore);
    assert.equal(await streamAborts("deadline"), deadlineBefore);
  });
}

test("C-7 / DEC-59 b: el BFF nunca envía X-Acting-User-Id a documents (SELF ni TEAM)", async () => {
  const token = freshToken();
  assert.equal(
    (await get(`/me/overtime-requests/${REQUEST_ID}/evidence/${EVIDENCE_A}`, token)).statusCode,
    200,
  );
  assert.equal(
    (await get(`/team/overtime-exceptions/${REQUEST_ID}/evidence/${EVIDENCE_B}`, token)).statusCode,
    200,
  );
  assert.equal(h.upstream.documentsCalls.length, 2);
  assert.ok(h.upstream.documentsCalls.every((call) => call.actingUserId === undefined));
});
