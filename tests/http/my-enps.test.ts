/**
 * GAP-048 (Lote 4.6B, contrato compartido 4, C-69, C-73) — encuestas eNPS del portal:
 * `GET /me/enps` (`self_service:read`) y `POST /me/enps/:campaignId` (`self_service:punch`).
 *
 * El `employeeId` lo resuelve el servidor (people) y viaja a talent SOLO en `x-employee-id`. Lectura
 * con la clave de lectura, escritura con la de escritura. POST: UN solo envío; timeout → 503.
 *
 * C-69: un transporte de winston captura TODO el log del proceso (nivel `debug`) durante GET y POST
 * (éxito, validación, 409, timeout y JSON roto) y se comprueba que no aparecen ni el `employeeId` ni el
 * comentario; tampoco en las respuestas de error.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { transports, type transport } from "winston";

import {
  API,
  buildHarness,
  TEST_TALENT_READ_KEY,
  TEST_TALENT_WRITE_KEY,
  type Harness,
} from "../support/http-harness";
import { logger } from "../../src/shared/logger/logger";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const USER = randomUUID();
const CAMPAIGN = randomUUID();
const TOKEN = "token-enps";
const TOKEN_READ_ONLY = "token-enps-solo-lectura";
const TOKEN_PUNCH_ONLY = "token-enps-solo-fichaje";
const TOKEN_UNLINKED = "token-enps-sin-ficha";
/** Marca del comentario: no debe aparecer en ningún log ni respuesta de error. */
const COMMENT_MARK = "comentario-secreto-7f3a";

const PENDING_OK = {
  status: 200,
  body: {
    success: true,
    statusCode: 200,
    data: {
      campaigns: [
        { id: CAMPAIGN, title: "Clima laboral Q4", startsOn: "2026-12-01", endsOn: "2026-12-15" },
      ],
    },
  },
};
const CREATED = { status: 201, body: { success: true, statusCode: 201, data: {} } };

const talentError = (status: number, code: string) => ({
  status,
  body: { success: false, statusCode: status, code, message: "error de talent", data: null },
});

const getPending = (token = TOKEN, query = "") =>
  h.app.inject({
    method: "GET",
    url: `${API}/me/enps${query}`,
    headers: { authorization: `Bearer ${token}` },
  });

const submit = (payload: unknown, token = TOKEN, campaignId = CAMPAIGN) =>
  h.app.inject({
    method: "POST",
    url: `${API}/me/enps/${campaignId}`,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: payload as Record<string, unknown>,
  });

const responsesCalls = () => h.upstream.talentCalls.filter((call) => call.method === "POST");

before(async () => {
  h = await buildHarness();
  const employee = { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" };
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch"],
  });
  h.upstream.principals.set(TOKEN_READ_ONLY, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.principals.set(TOKEN_PUNCH_ONLY, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:punch"],
  });
  h.upstream.principals.set(TOKEN_UNLINKED, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch"],
  });
  h.upstream.employees.set(TOKEN, employee);
  h.upstream.employees.set(TOKEN_READ_ONLY, employee);
  h.upstream.employees.set(TOKEN_PUNCH_ONLY, employee);
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  h.upstream.talentCalls.length = 0;
  h.upstream.talent.pending = PENDING_OK;
  h.upstream.talent.responses = CREATED;
});

// ───────────────────────────── GET /me/enps ─────────────────────────────

test("GET /me/enps: campañas pendientes; empleado en cabecera con la clave de lectura", async () => {
  const res = await getPending();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, {
    campaigns: [
      { id: CAMPAIGN, title: "Clima laboral Q4", startsOn: "2026-12-01", endsOn: "2026-12-15" },
    ],
  });
  assert.equal(h.upstream.talentCalls.length, 1);
  const [call] = h.upstream.talentCalls;
  assert.equal(call.path, "/api/v1/talent/internal/enps/pending");
  assert.deepEqual(call.query, {});
  assert.equal(call.serviceName, "self-service");
  assert.equal(call.apiKey, TEST_TALENT_READ_KEY);
  assert.equal(call.tenantId, TENANT);
  assert.equal(call.employeeId, EMPLOYEE);
  assert.equal(call.authorization, undefined);
});

test("GET /me/enps: talent no reconoce al empleado como ACTIVE (404) → lista vacía", async () => {
  h.upstream.talent.pending = talentError(404, "TALENP0006");
  const res = await getPending();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, { campaigns: [] });
});

test("GET /me/enps: usuario sin ficha → 404 SSVSLF0001 y talent no se llama", async () => {
  const res = await getPending(TOKEN_UNLINKED);
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, "SSVSLF0001");
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("GET /me/enps: con query (p. ej. employeeId) → 422 sin llamar a talent", async () => {
  const res = await getPending(TOKEN, `?employeeId=${randomUUID()}`);
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVCOM0001");
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("GET /me/enps: sin self_service:read → 403", async () => {
  const res = await getPending(TOKEN_PUNCH_ONLY);
  assert.equal(res.statusCode, 403);
});

test("GET /me/enps: talent con error interno (500) → 503", async () => {
  h.upstream.talent.pending = talentError(500, "TALCOM0004");
  const res = await getPending();
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "SSVSLF0002");
});

// ───────────────────────────── POST /me/enps/:campaignId ─────────────────────────────

test("POST /me/enps/:id: 201 { submitted: true }; clave de escritura y comentario recortado", async () => {
  const res = await submit({ score: 9, comment: "  Buen ambiente  " });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.json().data, { submitted: true });
  const calls = responsesCalls();
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.path, `/api/v1/talent/internal/enps/campaigns/${CAMPAIGN}/responses`);
  assert.deepEqual(call.query, {});
  assert.equal(call.apiKey, TEST_TALENT_WRITE_KEY);
  assert.equal(call.tenantId, TENANT);
  assert.equal(call.employeeId, EMPLOYEE);
  assert.deepEqual(JSON.parse(call.rawBody), { score: 9, comment: "Buen ambiente" });
});

test("POST /me/enps/:id: comentario vacío, solo espacios o null → sin comentario", async () => {
  for (const comment of ["", "   ", null]) {
    h.upstream.talentCalls.length = 0;
    const res = await submit({ score: 0, comment });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(JSON.parse(responsesCalls()[0].rawBody), { score: 0 });
  }
  h.upstream.talentCalls.length = 0;
  assert.equal((await submit({ score: 10 })).statusCode, 201);
  assert.deepEqual(JSON.parse(responsesCalls()[0].rawBody), { score: 10 });
});

test("POST /me/enps/:id: comentario de 500 caracteres tras recortar → 201", async () => {
  const res = await submit({ score: 5, comment: `  ${"a".repeat(500)}  ` });
  assert.equal(res.statusCode, 201);
});

test("POST /me/enps/:id: score fuera de 0–10, no entero o ausente → 422 sin llamar a talent", async () => {
  for (const payload of [{ score: 11 }, { score: -1 }, { score: 5.5 }, { score: "5" }, {}]) {
    const res = await submit(payload);
    assert.equal(res.statusCode, 422, JSON.stringify(payload));
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("POST /me/enps/:id: comentario > 500 → 422 y el mensaje NO repite el comentario", async () => {
  const comment = `${COMMENT_MARK}${"x".repeat(501)}`;
  const res = await submit({ score: 6, comment });
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVCOM0001");
  assert.equal(res.body.includes(COMMENT_MARK), false);
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("POST /me/enps/:id: employeeId en el cuerpo → 422 sin llamar a talent", async () => {
  const res = await submit({ score: 6, employeeId: randomUUID() });
  assert.equal(res.statusCode, 422);
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("POST /me/enps/:id: campaignId no UUID → 422", async () => {
  const res = await submit({ score: 6 }, TOKEN, "no-es-uuid");
  assert.equal(res.statusCode, 422);
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("POST /me/enps/:id: sin self_service:punch → 403", async () => {
  const res = await submit({ score: 6 }, TOKEN_READ_ONLY);
  assert.equal(res.statusCode, 403);
  assert.equal(h.upstream.talentCalls.length, 0);
});

test("POST /me/enps/:id: 409 de talent → 409 SSVENP0001 «Ya respondiste esta encuesta.»", async () => {
  h.upstream.talent.responses = talentError(409, "TALENP0005");
  const res = await submit({ score: 8 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, "SSVENP0001");
  assert.equal(res.json().message, "Ya respondiste esta encuesta.");
  assert.equal(responsesCalls().length, 1);
});

test("POST /me/enps/:id: 404 y 422 de talent se propagan con código propio", async () => {
  for (const code of ["TALENP0001", "TALENP0006"]) {
    h.upstream.talent.responses = talentError(404, code);
    const notFound = await submit({ score: 8 });
    assert.equal(notFound.statusCode, 404, code);
    assert.equal(notFound.json().code, "SSVENP0002");
  }
  h.upstream.talent.responses = talentError(422, "TALENP0004");
  const res = await submit({ score: 8 });
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVENP0003");
});

test("POST /me/enps/:id: timeout de talent → 503 y UN solo envío (C-73)", async () => {
  h.upstream.talent.responses = { ...CREATED, delayMs: 2_500 };
  const res = await submit({ score: 8 });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "SSVSLF0002");
  assert.equal(responsesCalls().length, 1);
});

test("POST /me/enps/:id: talent 500 → 503 y UN solo envío", async () => {
  h.upstream.talent.responses = talentError(500, "TALCOM0004");
  const res = await submit({ score: 8 });
  assert.equal(res.statusCode, 503);
  assert.equal(responsesCalls().length, 1);
});

// ───────────────────────────── C-69: nada del que responde en el log ─────────────────────────────

test("C-69: ni el employeeId ni el comentario aparecen en el log (GET y POST, incluidos errores)", async () => {
  const lines: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (chunk: Buffer) => lines.push(chunk.toString("utf8")));
  const capture = new transports.Stream({ stream: sink, level: "debug" });
  const previousLevel = logger.level;
  const silenced: transport[] = logger.transports.filter((t) => t.silent !== true);
  for (const t of silenced) {
    t.silent = true;
  }
  logger.add(capture);
  logger.level = "debug";
  try {
    const comment = `${COMMENT_MARK} el equipo es bueno`;
    // GET: éxito, no elegible y talent caído.
    await getPending();
    h.upstream.talent.pending = talentError(404, "TALENP0006");
    await getPending();
    h.upstream.talent.pending = talentError(500, "TALCOM0004");
    await getPending();
    // POST: éxito, validación (comentario largo y score inválido), 409, 503 de talent y timeout.
    await submit({ score: 9, comment });
    await submit({ score: 9, comment: `${comment}${"x".repeat(600)}` });
    await submit({ score: 42, comment });
    h.upstream.talent.responses = talentError(409, "TALENP0005");
    await submit({ score: 9, comment });
    h.upstream.talent.responses = talentError(500, "TALCOM0004");
    await submit({ score: 9, comment });
    h.upstream.talent.responses = { ...CREATED, delayMs: 2_500 };
    const timedOut = await submit({ score: 9, comment });
    assert.equal(timedOut.statusCode, 503);
    // JSON roto con el comentario dentro.
    const malformed = await h.app.inject({
      method: "POST",
      url: `${API}/me/enps/${CAMPAIGN}`,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      payload: `{"score": 9, "comment": "${COMMENT_MARK}`,
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.body.includes(COMMENT_MARK), false);
    // Texto suelto (no JSON): `JSON.parse` citaría un fragmento; Fastify lo sustituye por su mensaje.
    const bareText = await h.app.inject({
      method: "POST",
      url: `${API}/me/enps/${CAMPAIGN}`,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      payload: `${COMMENT_MARK} texto suelto`,
    });
    assert.equal(bareText.statusCode, 400);
  } finally {
    logger.remove(capture);
    logger.level = previousLevel;
    for (const t of silenced) {
      t.silent = false;
    }
  }
  const log = lines.join("");
  assert.ok(log.length > 0, "el transporte debe haber capturado líneas");
  assert.ok(log.includes('"message":"request"'), "el log `request` propio debe estar capturado");
  assert.equal(log.includes(EMPLOYEE), false, "el employeeId no debe aparecer en el log");
  assert.equal(log.includes(COMMENT_MARK), false, "el comentario no debe aparecer en el log");
  // El log `request` solo lleva método, URL, estado y duración (más los metadatos fijos del logger).
  for (const line of lines
    .join("")
    .split("\n")
    .filter((l) => l.includes('"message":"request"'))) {
    const entry = JSON.parse(line) as Record<string, unknown>;
    const keys = Object.keys(entry)
      .filter(
        (k) => !["level", "message", "timestamp", "service", "role", "env", "context"].includes(k),
      )
      .sort();
    assert.deepEqual(keys, ["durationMs", "method", "statusCode", "url"]);
  }
});
