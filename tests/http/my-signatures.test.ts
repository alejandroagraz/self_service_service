/**
 * Lote 8.4A (brief común § 2.3 y § 2.6) — firma electrónica en el portal: `GET /me/signatures`,
 * `GET /me/signatures/:signerId`, `POST …/open`, `GET …/content`, `GET …/final/content`,
 * `POST …/step-up`, `POST …/sign`, `POST …/approve` y `POST …/decline`, sobre el ensamblado real de
 * Fastify con documents simulado por red.
 *
 *  - Identidad: `x-user-id` = usuario de la SESIÓN, `x-employee-id` = empleado del perfil de people;
 *    nunca del cliente (un `employee_id`/`user_id` en query o cuerpo → 422 sin llamar a documents).
 *  - C-8: `x-client-ip` = `request.ip` (con `X-Forwarded-For` desde un proxy de confianza) y
 *    `x-client-ua` = `user-agent` (≤ 256; con controles o mal formado, no viaja).
 *  - Claves: LECTURA en bandeja, detalle y descargas; ESCRITURA en open, step-up, sign, approve y decline.
 *  - Errores de documents propagados con su MISMO código `DOCSIG…` y status; código no previsto,
 *    status distinto, caída o contrato roto → 503 `SSVSLF0002`.
 *  - Reintentos: lecturas y `open` ante fallo transitorio; step-up/sign/approve/decline, UN intento.
 *  - Limitadores por usuario: step-up 5/15 min; sign+approve+decline 10/min; open+descargas 30/min.
 *  - Ningún log contiene título, mensaje, nombre tecleado, comentario ni código OTP.
 */
import "../support/test-env";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { transports, type transport } from "winston";

import { logger } from "../../src/shared/logger/logger";
import {
  API,
  buildHarness,
  createdData,
  okData,
  TEST_DOCUMENTS_UPLOAD_KEY,
  TEST_SERVICE_KEY,
  type Harness,
  type UpstreamResponse,
} from "../support/http-harness";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const OTHER = randomUUID();
const SIGNER = randomUUID();
const REQUEST = randomUUID();
const CHALLENGE = randomUUID();
const TITLE = "Contrato confidencial de prueba";
const MESSAGE = "Mensaje privado de la solicitud";
const TYPED_NAME = "Ana María Pérez";
const COMMENT = "Comentario privado del rechazo";
const OTP = "482913";
const BYTES = Buffer.from("%PDF-1.7\nversion congelada\n%%EOF\n", "latin1");
const FINAL_BYTES = Buffer.from("%PDF-1.7\nsellado\n%%EOF\n", "latin1");
const VIEWED_AT = "2026-12-18T10:00:00.000Z";
const ACTED_AT = "2026-12-18T10:05:00.000Z";
const UA = "Mozilla/5.0 (X11; Linux x86_64) Prueba/1.0";
const CLIENT_IP = "203.0.113.7";

const SIGNATURES_PATH = "/api/v1/documents/internal/signatures";
const SIGNER_PATH = `${SIGNATURES_PATH}/${SIGNER}`;

/** Un usuario NUEVO por test: los limitadores por usuario no se contaminan entre tests. */
let user = randomUUID();
let token = "";
const TOKEN_PUNCH_ONLY = "token-firma-solo-fichaje";

const newSession = (): void => {
  user = randomUUID();
  token = `token-firma-${user}`;
  h.upstream.principals.set(token, {
    userId: user,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch"],
  });
  h.upstream.employees.set(token, { employeeId: EMPLOYEE, userId: user, fullName: "Ana Pérez" });
};

const signatureJson = (overrides: Record<string, unknown> = {}) => ({
  signer_id: SIGNER,
  request_id: REQUEST,
  title: TITLE,
  message: MESSAGE,
  role: "SIGNER",
  status: "PENDING",
  request_status: "IN_PROGRESS",
  routing: "SEQUENTIAL",
  routing_order: 1,
  expires_at: "2027-01-02T10:00:00.000Z",
  viewed_at: null,
  acted_at: null,
  decline_reason_code: null,
  created_at: "2026-12-18T09:00:00.000Z",
  completed_at: null,
  ...overrides,
});

const docsigError = (status: number, code: string, errors: unknown[] = []): UpstreamResponse => ({
  status,
  body: { success: false, statusCode: status, code, message: "x", data: null, errors },
});

const headers = (extra: Record<string, string> = {}, who = token) => ({
  authorization: `Bearer ${who}`,
  "user-agent": UA,
  "x-forwarded-for": CLIENT_IP,
  ...extra,
});

const get = (path: string, extra: Record<string, string> = {}, who = token) =>
  h.app.inject({ method: "GET", url: `${API}${path}`, headers: headers(extra, who) });

const post = (path: string, payload?: unknown, extra: Record<string, string> = {}, who = token) =>
  h.app.inject({
    method: "POST",
    url: `${API}${path}`,
    headers: {
      ...headers(extra, who),
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const SIGN_BODY = { challenge_id: CHALLENGE, code: OTP, typed_name: TYPED_NAME };

before(async () => {
  h = await buildHarness();
  h.upstream.principals.set(TOKEN_PUNCH_ONLY, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["self_service:punch"],
  });
  h.upstream.employees.set(TOKEN_PUNCH_ONLY, {
    employeeId: EMPLOYEE,
    userId: randomUUID(),
    fullName: "Ana Pérez",
  });
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  newSession();
  h.upstream.peopleStatus = null;
  h.upstream.documentsApiCalls.length = 0;
  const api = h.upstream.documentsApi;
  api.signatures = okData({ items: [signatureJson()], next_cursor: "c2lndWllbnRl" });
  api.signatureDetail = okData(signatureJson());
  api.signatureOpen = okData(signatureJson({ status: "VIEWED", viewed_at: VIEWED_AT }));
  api.signatureStepUp = createdData({
    challenge_id: CHALLENGE,
    method: "EMAIL_OTP",
    expires_at: "2026-12-18T10:10:00.000Z",
    attempts_left: 5,
  });
  api.signatureSign = okData(
    signatureJson({ status: "SIGNED", viewed_at: VIEWED_AT, acted_at: ACTED_AT }),
  );
  api.signatureApprove = okData(
    signatureJson({
      role: "APPROVER",
      status: "APPROVED",
      viewed_at: VIEWED_AT,
      acted_at: ACTED_AT,
    }),
  );
  api.signatureDecline = okData(
    signatureJson({
      status: "DECLINED",
      request_status: "DECLINED",
      viewed_at: VIEWED_AT,
      acted_at: ACTED_AT,
      decline_reason_code: "NEEDS_CHANGES",
    }),
  );
  api.signatureContent = {
    status: 200,
    pdf: BYTES,
    headers: {
      "content-disposition": 'attachment; filename="contrato.pdf"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  };
  api.signatureFinalContent = { status: 200, pdf: FINAL_BYTES };
});

// ───────────────────────────── Claves, identidad y C-8 ─────────────────────────────

test("§ 2.3: LECTURA en bandeja, detalle y descargas; ESCRITURA en open, step-up, sign, approve y decline", async () => {
  assert.equal((await get("/me/signatures")).statusCode, 200);
  assert.equal((await get(`/me/signatures/${SIGNER}`)).statusCode, 200);
  assert.equal((await post(`/me/signatures/${SIGNER}/open`)).statusCode, 200);
  assert.equal((await get(`/me/signatures/${SIGNER}/content`)).statusCode, 200);
  assert.equal((await get(`/me/signatures/${SIGNER}/final/content`)).statusCode, 200);
  assert.equal((await post(`/me/signatures/${SIGNER}/step-up`)).statusCode, 201);
  assert.equal((await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY)).statusCode, 200);
  assert.equal(
    (await post(`/me/signatures/${SIGNER}/approve`, { challenge_id: CHALLENGE, code: OTP }))
      .statusCode,
    200,
  );
  assert.equal(
    (await post(`/me/signatures/${SIGNER}/decline`, { reason_code: "NEEDS_CHANGES" })).statusCode,
    200,
  );

  const keys = h.upstream.documentsApiCalls.map((call) => [
    `${call.method} ${call.path}`,
    call.apiKey,
  ]);
  assert.deepEqual(keys, [
    [`GET ${SIGNATURES_PATH}`, TEST_SERVICE_KEY],
    [`GET ${SIGNER_PATH}`, TEST_SERVICE_KEY],
    [`POST ${SIGNER_PATH}/open`, TEST_DOCUMENTS_UPLOAD_KEY],
    [`GET ${SIGNER_PATH}/content`, TEST_SERVICE_KEY],
    [`GET ${SIGNER_PATH}/final/content`, TEST_SERVICE_KEY],
    [`POST ${SIGNER_PATH}/step-up`, TEST_DOCUMENTS_UPLOAD_KEY],
    [`POST ${SIGNER_PATH}/sign`, TEST_DOCUMENTS_UPLOAD_KEY],
    [`POST ${SIGNER_PATH}/approve`, TEST_DOCUMENTS_UPLOAD_KEY],
    [`POST ${SIGNER_PATH}/decline`, TEST_DOCUMENTS_UPLOAD_KEY],
  ]);
  for (const call of h.upstream.documentsApiCalls) {
    assert.equal(call.tenantId, TENANT, call.path);
    assert.equal(call.serviceName, "self-service", call.path);
    assert.equal(call.employeeId, EMPLOYEE, `${call.path}: empleado del perfil`);
    assert.equal(call.userId, user, `${call.path}: usuario de la sesión`);
    assert.equal(call.clientIp, CLIENT_IP, `${call.path}: request.ip tras el proxy de confianza`);
    assert.equal(call.clientUa, UA, call.path);
    assert.equal(call.authorization, undefined, "el token del usuario no viaja a documents");
  }
});

test("C-8: UA con controles o vacío no viaja; UA largo se recorta a 256; IP inválida no viaja", async () => {
  await get(`/me/signatures/${SIGNER}`, { "user-agent": `Prueba\u0085oculta` });
  await get(`/me/signatures/${SIGNER}`, { "user-agent": "   " });
  await get(`/me/signatures/${SIGNER}`, { "user-agent": "x".repeat(400) });
  await get(`/me/signatures/${SIGNER}`, { "x-forwarded-for": "no-es-una-ip" });
  const [control, blank, long, badIp] = h.upstream.documentsApiCalls;
  assert.equal(control.clientUa, undefined, "carácter de control → sin cabecera");
  assert.equal(blank.clientUa, undefined, "vacío → sin cabecera");
  assert.equal(long.clientUa, "x".repeat(256));
  assert.equal(badIp.clientIp, undefined, "request.ip no reconocible → sin cabecera");
});

test("identidad: employee_id/user_id del cliente en query o cuerpo → 422 sin llamar a documents", async () => {
  for (const res of [
    await get(`/me/signatures?employee_id=${OTHER}`),
    await get(`/me/signatures?user_id=${OTHER}`),
    await get(`/me/signatures/${SIGNER}?employee_id=${OTHER}`),
    await post(`/me/signatures/${SIGNER}/open`, { user_id: OTHER }),
    await post(`/me/signatures/${SIGNER}/step-up`, { employee_id: OTHER }),
    await post(`/me/signatures/${SIGNER}/sign`, { ...SIGN_BODY, user_id: OTHER }),
    await post(`/me/signatures/${SIGNER}/decline`, {
      reason_code: "OTHER",
      employee_id: OTHER,
    }),
    await get("/me/signatures/no-uuid"),
  ]) {
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

test("permiso: sin self_service:read → 403; sin ficha en people → 404 SSVSLF0001 sin llamar a documents", async () => {
  const forbidden = await get("/me/signatures", {}, TOKEN_PUNCH_ONLY);
  assert.equal(forbidden.statusCode, 403);
  h.upstream.peopleStatus = 404;
  const unlinked = await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

// ───────────────────────────── Bandeja y detalle ─────────────────────────────

test("bandeja: scope pending por defecto; history y cursor se reenvían; extras descartados", async () => {
  h.upstream.documentsApi.signatures = okData({
    items: [
      signatureJson({ original_sha256: "a".repeat(64), ip: "10.0.0.1", typed_name: "x" }),
      signatureJson({ signer_id: randomUUID(), role: "CC", routing_order: 0, message: null }),
    ],
    next_cursor: null,
  });
  const res = await get("/me/signatures");
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.data.items[0], signatureJson(), "hashes, IP y nombre tecleado no salen");
  assert.equal(body.data.items[1].message, null);
  assert.equal(body.data.next_cursor, null);
  assert.equal(body.meta, undefined);
  assert.deepEqual(h.upstream.documentsApiCalls[0].query, { scope: "pending" });

  await get("/me/signatures?scope=history&cursor=YWJj-_");
  assert.deepEqual(h.upstream.documentsApiCalls[1].query, { scope: "history", cursor: "YWJj-_" });
});

test("bandeja: query inválida → 422; caída, status no previsto o contrato roto → 503", async () => {
  for (const query of ["scope=all", "cursor=a%2Fb", "page=1"]) {
    const res = await get(`/me/signatures?${query}`);
    assert.equal(res.statusCode, 422, query);
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);

  for (const response of [
    docsigError(503, "DOCCOM0005"),
    docsigError(403, "DOCSVC0001"),
    docsigError(404, "DOCSIG0004"),
    okData([signatureJson()]),
    okData({ items: [signatureJson({ status: "BORRADOR" })], next_cursor: null }),
    okData({ items: [signatureJson({ title: "" })], next_cursor: null }),
    okData({ items: [signatureJson({ role: "CC" })], next_cursor: null }),
    okData({ items: [signatureJson({ routing_order: 21 })], next_cursor: null }),
    okData({ items: [signatureJson({ expires_at: "2027-01-02" })], next_cursor: null }),
    okData({ items: [], next_cursor: "no/válido" }),
  ]) {
    h.upstream.documentsApi.signatures = response;
    const res = await get("/me/signatures");
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 140));
    assert.equal(res.json().code, "SSVSLF0002");
  }
});

test("detalle: 404 DOCSIG0004 propagado; otro firmante en la respuesta → 503", async () => {
  const res = await get(`/me/signatures/${SIGNER.toUpperCase()}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, signatureJson());
  assert.equal(h.upstream.documentsApiCalls[0].path, SIGNER_PATH, "id en minúsculas");

  h.upstream.documentsApi.signatureDetail = docsigError(404, "DOCSIG0004");
  const missing = await get(`/me/signatures/${SIGNER}`);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, "DOCSIG0004");

  h.upstream.documentsApi.signatureDetail = okData(signatureJson({ signer_id: randomUUID() }));
  assert.equal((await get(`/me/signatures/${SIGNER}`)).statusCode, 503);
});

// ───────────────────────────── open y descargas ─────────────────────────────

test("open: sin cuerpo (o `{}`); estado tras abrir; DOCSIG0009/0008/0011 propagados; idempotente (reintenta)", async () => {
  const res = await post(`/me/signatures/${SIGNER}/open`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.viewed_at, VIEWED_AT);
  assert.equal((await post(`/me/signatures/${SIGNER}/open`, {})).statusCode, 200);

  for (const [status, code] of [
    [409, "DOCSIG0009"],
    [409, "DOCSIG0008"],
    [423, "DOCSIG0011"],
    [404, "DOCSIG0004"],
  ] as const) {
    h.upstream.documentsApi.signatureOpen = docsigError(status, code);
    const rejected = await post(`/me/signatures/${SIGNER}/open`);
    assert.equal(rejected.statusCode, status, code);
    assert.equal(rejected.json().code, code);
  }

  h.upstream.documentsApi.signatureOpen = okData(signatureJson({ viewed_at: null }));
  assert.equal((await post(`/me/signatures/${SIGNER}/open`)).statusCode, 503, "sin viewed_at");

  h.upstream.documentsApiCalls.length = 0;
  h.upstream.documentsApi.signatureOpen = docsigError(503, "DOCCOM0005");
  assert.equal((await post(`/me/signatures/${SIGNER}/open`)).statusCode, 503);
  assert.equal(
    h.upstream.documentsApiCalls.length,
    3,
    "open es idempotente: reintento transitorio",
  );
});

test("contenido: stream PDF con cabeceras; 409 DOCSIG0012 y 404 DOCSIG0004 propagados; 409 con otro código → 503", async () => {
  const res = await get(`/me/signatures/${SIGNER}/content`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, BYTES);
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.headers["content-disposition"], 'attachment; filename="contrato.pdf"');
  assert.equal(res.headers["cache-control"], "private, no-store");

  for (const [status, code] of [
    [409, "DOCSIG0012"],
    [404, "DOCSIG0004"],
  ] as const) {
    h.upstream.documentsApi.signatureContent = docsigError(status, code);
    const rejected = await get(`/me/signatures/${SIGNER}/content`);
    assert.equal(rejected.statusCode, status, code);
    assert.equal(rejected.json().code, code);
  }

  for (const [status, code] of [
    [409, "DOCSIG0007"],
    [409, "DOCDST0000"],
    [404, "DOCSIG0012"],
  ] as const) {
    h.upstream.documentsApi.signatureContent = docsigError(status, code);
    const unexpected = await get(`/me/signatures/${SIGNER}/content`);
    assert.equal(unexpected.statusCode, 503, `${String(status)} ${code}`);
    assert.equal(unexpected.json().code, "SSVSLF0002");
  }

  h.upstream.documentsApiCalls.length = 0;
  h.upstream.documentsApi.signatureContent = { status: 503 };
  assert.equal((await get(`/me/signatures/${SIGNER}/content`)).statusCode, 503);
  assert.equal(h.upstream.documentsApiCalls.length, 3, "lectura: reintento transitorio");
});

test("PDF final: stream; 409 DOCSIG0007 si la solicitud no está COMPLETED", async () => {
  const res = await get(`/me/signatures/${SIGNER}/final/content`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, FINAL_BYTES);

  h.upstream.documentsApi.signatureFinalContent = docsigError(409, "DOCSIG0007");
  const notCompleted = await get(`/me/signatures/${SIGNER}/final/content`);
  assert.equal(notCompleted.statusCode, 409);
  assert.equal(notCompleted.json().code, "DOCSIG0007");

  h.upstream.documentsApi.signatureFinalContent = docsigError(409, "DOCSIG0012");
  assert.equal((await get(`/me/signatures/${SIGNER}/final/content`)).statusCode, 503);
});

// ───────────────────────────── step-up ─────────────────────────────

test("step-up: 201 { challenge_id, method, expires_at } sin extras; UN intento; rechazos propagados", async () => {
  const res = await post(`/me/signatures/${SIGNER}/step-up`);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.json().data, {
    challenge_id: CHALLENGE,
    method: "EMAIL_OTP",
    expires_at: "2026-12-18T10:10:00.000Z",
  });

  h.upstream.documentsApi.signatureStepUp = docsigError(423, "DOCSIG0018", [
    { field: "locked_until", issue: "2026-12-19T10:00:00.000Z" },
  ]);
  const locked = await post(`/me/signatures/${SIGNER}/step-up`);
  assert.equal(locked.statusCode, 423);
  assert.equal(locked.json().code, "DOCSIG0018");
  assert.deepEqual(locked.json().errors, [
    { field: "locked_until", issue: "2026-12-19T10:00:00.000Z" },
  ]);

  for (const [status, code] of [
    [429, "DOCSIG0010"],
    [409, "DOCSIG0012"],
    [503, "DOCSIG0016"],
  ] as const) {
    h.upstream.documentsApi.signatureStepUp = docsigError(status, code);
    const rejected = await post(`/me/signatures/${SIGNER}/step-up`);
    assert.equal(rejected.statusCode, status, code);
    assert.equal(rejected.json().code, code);
  }

  // Usuario nuevo: este test ya gastó los 5 retos de su ventana de 15 min.
  newSession();
  h.upstream.documentsApiCalls.length = 0;
  h.upstream.documentsApi.signatureStepUp = docsigError(502, "DOCCOM0005");
  const down = await post(`/me/signatures/${SIGNER}/step-up`);
  assert.equal(down.statusCode, 503);
  assert.equal(down.json().code, "SSVSLF0002");
  assert.equal(h.upstream.documentsApiCalls.length, 1, "step-up: un solo intento");
});

test("step-up: 5 cada 15 min por usuario; el 6.º → 429 SSVCOM0007 sin llamar a documents", async () => {
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await post(`/me/signatures/${SIGNER}/step-up`)).statusCode, 201);
  }
  const limited = await post(`/me/signatures/${SIGNER}/step-up`);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "SSVCOM0007");
  assert.equal(h.upstream.documentsApiCalls.length, 5);
});

// ───────────────────────────── sign / approve / decline ─────────────────────────────

test("sign: cuerpo snake_case reenviado tal cual (typed_name recortado); vista SIGNED", async () => {
  const res = await post(`/me/signatures/${SIGNER}/sign`, {
    ...SIGN_BODY,
    typed_name: `  ${TYPED_NAME}  `,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.status, "SIGNED");
  const [call] = h.upstream.documentsApiCalls;
  assert.equal(call.contentType, "application/json");
  assert.deepEqual(JSON.parse(call.body.toString("utf8")), SIGN_BODY);
});

test("sign: validación del cuerpo → 422 SSVCOM0001 sin llamar a documents y sin repetir el valor", async () => {
  const invalid: Record<string, unknown>[] = [
    {},
    { ...SIGN_BODY, code: "12345" },
    { ...SIGN_BODY, code: "1234567" },
    { ...SIGN_BODY, code: 123456 },
    { ...SIGN_BODY, code: "12a456" },
    { ...SIGN_BODY, challenge_id: "no-uuid" },
    { ...SIGN_BODY, typed_name: "   " },
    { ...SIGN_BODY, typed_name: "x".repeat(201) },
    { ...SIGN_BODY, typed_name: "Ana\uD800" },
    { ...SIGN_BODY, typed_name: "Ana\nPérez" },
    { ...SIGN_BODY, typed_name: 42 },
  ];
  for (const payload of invalid) {
    newSession();
    const res = await post(`/me/signatures/${SIGNER}/sign`, payload);
    assert.equal(res.statusCode, 422, JSON.stringify(payload));
    assert.equal(res.json().code, "SSVCOM0001");
    for (const value of Object.values(payload)) {
      if (typeof value === "string" && value.trim().length > 3 && value !== CHALLENGE) {
        assert.ok(!res.body.includes(value), "el 422 no repite el valor recibido");
      }
    }
  }
  newSession();
  assert.equal((await post(`/me/signatures/${SIGNER}/sign`)).statusCode, 422, "sin cuerpo");
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

test("sign: DOCSIG0017 con attempts_left y DOCSIG0018/0012/0014/0016 propagados; UN intento", async () => {
  h.upstream.documentsApi.signatureSign = docsigError(422, "DOCSIG0017", [
    { field: "attempts_left", issue: "3" },
  ]);
  const invalid = await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.json().code, "DOCSIG0017");
  assert.deepEqual(invalid.json().errors, [{ field: "attempts_left", issue: "3" }]);

  for (const [status, code] of [
    [423, "DOCSIG0018"],
    [409, "DOCSIG0012"],
    [409, "DOCSIG0014"],
    [409, "DOCSIG0007"],
    [503, "DOCSIG0016"],
  ] as const) {
    h.upstream.documentsApi.signatureSign = docsigError(status, code);
    const rejected = await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
    assert.equal(rejected.statusCode, status, code);
    assert.equal(rejected.json().code, code);
  }

  h.upstream.documentsApiCalls.length = 0;
  for (const response of [
    docsigError(503, "DOCCOM0005"),
    docsigError(422, "DOCSIG0001"),
    docsigError(409, "DOCSIG0004"),
    docsigError(422, "DOCCOM0001"),
    okData(signatureJson({ status: "VIEWED", viewed_at: VIEWED_AT })),
  ]) {
    newSession();
    h.upstream.documentsApi.signatureSign = response;
    const res = await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 120));
    assert.equal(res.json().code, "SSVSLF0002");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 5, "sign: un solo intento por petición");
});

test("approve: cuerpo { challenge_id, code }; vista APPROVED; typed_name no admitido", async () => {
  const res = await post(`/me/signatures/${SIGNER}/approve`, {
    challenge_id: CHALLENGE,
    code: OTP,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.status, "APPROVED");
  assert.deepEqual(JSON.parse(h.upstream.documentsApiCalls[0].body.toString("utf8")), {
    challenge_id: CHALLENGE,
    code: OTP,
  });
  assert.equal((await post(`/me/signatures/${SIGNER}/approve`, SIGN_BODY)).statusCode, 422);
});

test("decline: reason_code del catálogo; comentario recortado (vacío = sin comentario); ≤ 500", async () => {
  const res = await post(`/me/signatures/${SIGNER}/decline`, {
    reason_code: "NEEDS_CHANGES",
    comment: `  ${COMMENT}  `,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.status, "DECLINED");
  assert.equal(res.json().data.decline_reason_code, "NEEDS_CHANGES");
  assert.deepEqual(JSON.parse(h.upstream.documentsApiCalls[0].body.toString("utf8")), {
    reason_code: "NEEDS_CHANGES",
    comment: COMMENT,
  });

  await post(`/me/signatures/${SIGNER}/decline`, { reason_code: "OTHER", comment: "   " });
  assert.deepEqual(JSON.parse(h.upstream.documentsApiCalls[1].body.toString("utf8")), {
    reason_code: "OTHER",
  });

  h.upstream.documentsApiCalls.length = 0;
  for (const payload of [
    {},
    { reason_code: "BORED" },
    { reason_code: "OTHER", comment: "x".repeat(501) },
    { reason_code: "OTHER", comment: "a\u0000b" },
    { reason_code: "OTHER", comment: 5 },
  ]) {
    const rejected = await post(`/me/signatures/${SIGNER}/decline`, payload);
    assert.equal(rejected.statusCode, 422, JSON.stringify(payload).slice(0, 60));
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);

  const multiline = await post(`/me/signatures/${SIGNER}/decline`, {
    reason_code: "OTHER",
    comment: "línea 1\nlínea 2",
  });
  assert.equal(multiline.statusCode, 200, "los saltos de línea se admiten en el comentario");
});

test("sign/approve/decline: 10/min por usuario en común; el 11.º → 429", async () => {
  for (let i = 0; i < 10; i += 1) {
    const path = ["sign", "approve", "decline"][i % 3];
    const payload =
      path === "sign"
        ? SIGN_BODY
        : path === "approve"
          ? { challenge_id: CHALLENGE, code: OTP }
          : { reason_code: "OTHER" };
    assert.equal((await post(`/me/signatures/${SIGNER}/${path}`, payload)).statusCode, 200, path);
  }
  const limited = await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "SSVCOM0007");
});

test("open + descargas: 30/min por usuario en común; la 31.ª → 429", async () => {
  for (let i = 0; i < 30; i += 1) {
    const res =
      i % 3 === 0
        ? await post(`/me/signatures/${SIGNER}/open`)
        : i % 3 === 1
          ? await get(`/me/signatures/${SIGNER}/content`)
          : await get(`/me/signatures/${SIGNER}/final/content`);
    assert.equal(res.statusCode, 200, String(i));
  }
  assert.equal((await get(`/me/signatures/${SIGNER}/content`)).statusCode, 429);
  assert.equal((await get(`/me/signatures/${SIGNER}`)).statusCode, 200, "el detalle no cuenta");
});

// ───────────────────────────── Sin datos sensibles en logs ─────────────────────────────

/** Captura TODO el log del proceso (nivel `debug`) mientras corre `run`. */
const captureLogs = async (run: () => Promise<void>): Promise<string> => {
  const chunks: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  const capture = new transports.Stream({ stream: sink, level: "debug" });
  const previousLevel = logger.level;
  const silenced: transport[] = logger.transports.filter((t) => t.silent !== true);
  for (const t of silenced) {
    t.silent = true;
  }
  logger.add(capture);
  logger.level = "debug";
  try {
    await run();
  } finally {
    logger.remove(capture);
    logger.level = previousLevel;
    for (const t of silenced) {
      t.silent = false;
    }
  }
  return chunks.join("");
};

test("logs: ni título, ni mensaje, ni nombre tecleado, ni comentario, ni código OTP", async () => {
  const output = await captureLogs(async () => {
    await get("/me/signatures");
    await post(`/me/signatures/${SIGNER}/open`);
    await get(`/me/signatures/${SIGNER}/content`);
    await post(`/me/signatures/${SIGNER}/step-up`);
    await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
    await post(`/me/signatures/${SIGNER}/decline`, { reason_code: "OTHER", comment: COMMENT });
    // Rechazos y validación: el errorHandler registra code, url y detalles.
    await post(`/me/signatures/${SIGNER}/sign`, { ...SIGN_BODY, typed_name: `${TYPED_NAME}\n` });
    await post(`/me/signatures/${SIGNER}/sign`, { ...SIGN_BODY, code: `${OTP}9` });
    await post(`/me/signatures/${SIGNER}/decline`, {
      reason_code: "OTHER",
      comment: `${COMMENT}${"x".repeat(500)}`,
    });
    h.upstream.documentsApi.signatureSign = docsigError(422, "DOCSIG0017", [
      { field: "attempts_left", issue: "2" },
    ]);
    await post(`/me/signatures/${SIGNER}/approve`, { challenge_id: CHALLENGE, code: OTP });
    await post(`/me/signatures/${SIGNER}/sign`, SIGN_BODY);
    h.upstream.documentsApi.signatures = okData({
      items: [signatureJson({ status: "X" })],
      next_cursor: null,
    });
    await get("/me/signatures");
  });
  assert.ok(output.length > 0, "el capturador recibió líneas");
  for (const secret of [TITLE, MESSAGE, TYPED_NAME, COMMENT, OTP]) {
    assert.ok(!output.includes(secret), `el log contiene «${secret}»`);
  }
});
