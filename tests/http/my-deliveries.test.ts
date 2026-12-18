/**
 * Lote 8.3B (brief común § 7, D-8.3-9, C2-10) — documentos recibidos por distribución en el portal:
 * `GET /me/deliveries`, `POST /me/deliveries/:deliveryId/open`, `GET /me/deliveries/:deliveryId/content`
 * y `POST /me/deliveries/:deliveryId/acknowledge`, sobre el ensamblado real de Fastify con dobles por red.
 *
 *  - El `employeeId` sale SIEMPRE del perfil de people (C10) y viaja en la RUTA interna de documents.
 *  - Clave de LECTURA en la lista y el contenido; clave de ESCRITURA SOLO en `open` y `acknowledge`.
 *  - 404/410 → `SSVDOC0002`; contenido sin abrir (409) → `SSVDOC0003`; acuse no admitido (409) →
 *    `SSVDOC0004`; caída, status no previsto o contrato roto → 503 `SSVSLF0002`.
 *  - Ningún log contiene el título, el mensaje ni el nombre de fichero de una entrega.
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
  okData,
  pagedData,
  TEST_DOCUMENTS_UPLOAD_KEY,
  TEST_SERVICE_KEY,
  type Harness,
} from "../support/http-harness";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const OTHER_EMPLOYEE = randomUUID();
const USER = randomUUID();
const DELIVERY = randomUUID();
const DISTRIBUTION = randomUUID();
const TOKEN = "token-entregas";
const TOKEN_PUNCH_ONLY = "token-entregas-solo-fichaje";
const TITLE = "Circular confidencial de prueba";
const MESSAGE = "Mensaje privado de la distribución";
const FILE_NAME = "politica-interna-secreta.pdf";
const BYTES = Buffer.from("%PDF-1.7\nbytes de la circular\n%%EOF\n", "latin1");
const READ_AT = "2026-12-17T10:00:00.000Z";
const ACK_AT = "2026-12-17T10:05:00.000Z";

const DELIVERIES_PATH = `/api/v1/documents/internal/employees/${EMPLOYEE}/deliveries`;

const deliveryJson = (overrides: Record<string, unknown> = {}) => ({
  id: DELIVERY,
  distributionId: DISTRIBUTION,
  title: TITLE,
  message: MESSAGE,
  requiresAcknowledgment: true,
  status: "DELIVERED",
  deliveredAt: "2026-12-16T09:00:00.000Z",
  readAt: null,
  acknowledgedAt: null,
  hasDocument: true,
  fileName: FILE_NAME,
  ...overrides,
});

const auth = (token = TOKEN) => ({ authorization: `Bearer ${token}` });

const get = (path: string, token = TOKEN) =>
  h.app.inject({ method: "GET", url: `${API}${path}`, headers: auth(token) });

const post = (path: string, payload?: unknown, token = TOKEN) =>
  h.app.inject({
    method: "POST",
    url: `${API}${path}`,
    headers: {
      ...auth(token),
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

before(async () => {
  h = await buildHarness();
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch"],
  });
  h.upstream.principals.set(TOKEN_PUNCH_ONLY, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:punch"],
  });
  for (const token of [TOKEN, TOKEN_PUNCH_ONLY]) {
    h.upstream.employees.set(token, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
  }
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  h.upstream.peopleStatus = null;
  h.upstream.documentsApiCalls.length = 0;
  h.upstream.documentsApi.deliveries = pagedData([deliveryJson()]);
  h.upstream.documentsApi.deliveryOpen = okData({
    id: DELIVERY,
    status: "READ",
    readAt: READ_AT,
    acknowledgedAt: null,
  });
  h.upstream.documentsApi.deliveryAcknowledge = okData({
    id: DELIVERY,
    status: "ACKNOWLEDGED",
    readAt: READ_AT,
    acknowledgedAt: ACK_AT,
  });
  h.upstream.documentsApi.deliveryContent = {
    status: 200,
    pdf: BYTES,
    headers: {
      "content-disposition": 'attachment; filename="circular.pdf"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  };
});

const errorResponse = (status: number) => ({
  status,
  body: { success: false, statusCode: status, code: "DOCDST0000", data: null },
});

// ───────────────────────────── Claves por llamada (D-8.3-9) ─────────────────────────────

test("D-8.3-9: lista y contenido con la clave de LECTURA; open y acknowledge con la de ESCRITURA", async () => {
  assert.equal((await get("/me/deliveries")).statusCode, 200);
  assert.equal((await post(`/me/deliveries/${DELIVERY}/open`)).statusCode, 200);
  assert.equal((await get(`/me/deliveries/${DELIVERY}/content`)).statusCode, 200);
  assert.equal((await post(`/me/deliveries/${DELIVERY}/acknowledge`)).statusCode, 200);

  const keys = h.upstream.documentsApiCalls.map((call) => [
    `${call.method} ${call.path}`,
    call.apiKey,
  ]);
  assert.deepEqual(keys, [
    [`GET ${DELIVERIES_PATH}`, TEST_SERVICE_KEY],
    [`POST ${DELIVERIES_PATH}/${DELIVERY}/open`, TEST_DOCUMENTS_UPLOAD_KEY],
    [`GET ${DELIVERIES_PATH}/${DELIVERY}/content`, TEST_SERVICE_KEY],
    [`POST ${DELIVERIES_PATH}/${DELIVERY}/acknowledge`, TEST_DOCUMENTS_UPLOAD_KEY],
  ]);
  for (const call of h.upstream.documentsApiCalls) {
    assert.equal(call.tenantId, TENANT);
    assert.equal(call.serviceName, "self-service");
    assert.equal(call.authorization, undefined, "el token del usuario no viaja a documents");
  }
});

// ───────────────────────────── GET /me/deliveries ─────────────────────────────

test("lista: empleado del servidor en la ruta, page reenviada, DTO del contrato y meta", async () => {
  h.upstream.documentsApi.deliveries = pagedData(
    [
      deliveryJson({ internalOnly: "x", contentSha256: "f".repeat(64) }),
      deliveryJson({
        id: randomUUID(),
        status: "ACKNOWLEDGED",
        message: null,
        readAt: READ_AT,
        acknowledgedAt: ACK_AT,
        hasDocument: false,
        fileName: undefined,
      }),
    ],
    { page: 2, pageSize: 20, total: 22 },
  );
  const res = await get("/me/deliveries?page=2");
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.data[0], deliveryJson(), "los campos extra de documents se descartan");
  assert.equal(body.data[1].fileName, null, "fileName ausente → null");
  assert.equal(body.data[1].message, null);
  assert.deepEqual(body.meta, { page: 2, pageSize: 20, total: 22, totalPages: 2 });

  const [call] = h.upstream.documentsApiCalls;
  assert.equal(call.path, DELIVERIES_PATH);
  assert.deepEqual(call.query, { page: "2" });
});

test("lista: employeeId u otro parámetro del cliente → 422 sin llamar a documents", async () => {
  for (const query of [`employeeId=${OTHER_EMPLOYEE}`, "page=0", "page=x", "pageSize=5"]) {
    const res = await get(`/me/deliveries?${query}`);
    assert.equal(res.statusCode, 422, query);
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

test("lista: 503 fail-closed ante caída, status no previsto o contrato roto", async () => {
  for (const response of [
    errorResponse(503),
    errorResponse(403),
    errorResponse(404),
    pagedData([deliveryJson({ status: "PENDING" })]),
    pagedData([deliveryJson({ status: "REVOKED" })]),
    pagedData([deliveryJson({ title: "" })]),
    pagedData([deliveryJson({ requiresAcknowledgment: "yes" })]),
    pagedData([deliveryJson({ id: "no-uuid" })]),
    okData([deliveryJson()]),
  ]) {
    h.upstream.documentsApi.deliveries = response;
    const res = await get("/me/deliveries");
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 120));
    assert.equal(res.json().code, "SSVSLF0002");
  }
});

test("lista: exige self_service:read; sin ficha en people → 404 SSVSLF0001 sin llamar a documents", async () => {
  assert.equal((await get("/me/deliveries", TOKEN_PUNCH_ONLY)).statusCode, 403);
  h.upstream.peopleStatus = 404;
  const unlinked = await get("/me/deliveries");
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

// ───────────────────────────── POST /me/deliveries/:id/open ─────────────────────────────

test("open: devuelve el estado; sin cuerpo, `{}` vale; 404/410 → SSVDOC0002", async () => {
  const res = await post(`/me/deliveries/${DELIVERY.toUpperCase()}/open`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, {
    id: DELIVERY,
    status: "READ",
    readAt: READ_AT,
    acknowledgedAt: null,
  });
  assert.equal(
    h.upstream.documentsApiCalls[0].path,
    `${DELIVERIES_PATH}/${DELIVERY}/open`,
    "id normalizado en minúsculas",
  );
  assert.equal((await post(`/me/deliveries/${DELIVERY}/open`, {})).statusCode, 200);

  for (const status of [404, 410]) {
    h.upstream.documentsApi.deliveryOpen = errorResponse(status);
    const missing = await post(`/me/deliveries/${DELIVERY}/open`);
    assert.equal(missing.statusCode, 404, String(status));
    assert.equal(missing.json().code, "SSVDOC0002");
  }
});

test("open: employeeId en cuerpo o query, o id no uuid → 422 sin llamar a documents", async () => {
  for (const [path, payload] of [
    [`/me/deliveries/${DELIVERY}/open`, { employeeId: OTHER_EMPLOYEE }],
    [`/me/deliveries/${DELIVERY}/open?employeeId=${OTHER_EMPLOYEE}`, undefined],
    ["/me/deliveries/no-uuid/open", undefined],
  ] as const) {
    const res = await post(path, payload);
    assert.equal(res.statusCode, 422, path);
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

test("open: caída (tras reintentar: idempotente), 409 no previsto o estado incoherente → 503", async () => {
  h.upstream.documentsApi.deliveryOpen = errorResponse(503);
  const down = await post(`/me/deliveries/${DELIVERY}/open`);
  assert.equal(down.statusCode, 503);
  assert.equal(down.json().code, "SSVSLF0002");
  assert.equal(
    h.upstream.documentsApiCalls.length,
    3,
    "open es idempotente: reintento transitorio",
  );

  for (const response of [
    errorResponse(409),
    okData({ id: DELIVERY, status: "DELIVERED", readAt: null, acknowledgedAt: null }),
    okData({ id: DELIVERY, status: "READ", readAt: null, acknowledgedAt: null }),
    okData({ id: randomUUID(), status: "READ", readAt: READ_AT, acknowledgedAt: null }),
    okData({ id: DELIVERY, status: "ACKNOWLEDGED", readAt: READ_AT, acknowledgedAt: null }),
  ]) {
    h.upstream.documentsApi.deliveryOpen = response;
    const res = await post(`/me/deliveries/${DELIVERY}/open`);
    assert.equal(res.statusCode, 503, JSON.stringify(response.body).slice(0, 120));
  }
});

// ───────────────────────────── GET /me/deliveries/:id/content ─────────────────────────────

test("contenido: stream PDF con las cabeceras de documents; 409 → SSVDOC0003; 404/410 → SSVDOC0002", async () => {
  const res = await get(`/me/deliveries/${DELIVERY}/content`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, BYTES);
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.headers["content-disposition"], 'attachment; filename="circular.pdf"');
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.equal(res.headers["x-content-type-options"], "nosniff");

  h.upstream.documentsApi.deliveryContent = { status: 409 };
  const notOpened = await get(`/me/deliveries/${DELIVERY}/content`);
  assert.equal(notOpened.statusCode, 409);
  assert.equal(notOpened.json().code, "SSVDOC0003");

  for (const status of [404, 410]) {
    h.upstream.documentsApi.deliveryContent = { status };
    const missing = await get(`/me/deliveries/${DELIVERY}/content`);
    assert.equal(missing.statusCode, 404, String(status));
    assert.equal(missing.json().code, "SSVDOC0002");
  }
});

test("contenido: documents caído → 503 tras reintentar; query o id inválido → 422 sin llamar", async () => {
  h.upstream.documentsApi.deliveryContent = { status: 503 };
  const down = await get(`/me/deliveries/${DELIVERY}/content`);
  assert.equal(down.statusCode, 503);
  assert.equal(down.json().code, "SSVSLF0002");
  assert.equal(h.upstream.documentsApiCalls.length, 3);

  h.upstream.documentsApiCalls.length = 0;
  for (const path of [
    "/me/deliveries/no-uuid/content",
    `/me/deliveries/${DELIVERY}/content?employeeId=${OTHER_EMPLOYEE}`,
  ]) {
    const res = await get(path);
    assert.equal(res.statusCode, 422, path);
    assert.equal(res.json().code, "SSVCOM0001");
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

// ───────────────────────────── POST /me/deliveries/:id/acknowledge ─────────────────────────────

test("acknowledge: devuelve el estado; 409 → SSVDOC0004; 404/410 → SSVDOC0002; incoherente → 503", async () => {
  const res = await post(`/me/deliveries/${DELIVERY}/acknowledge`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, {
    id: DELIVERY,
    status: "ACKNOWLEDGED",
    readAt: READ_AT,
    acknowledgedAt: ACK_AT,
  });

  h.upstream.documentsApi.deliveryAcknowledge = errorResponse(409);
  const notAllowed = await post(`/me/deliveries/${DELIVERY}/acknowledge`);
  assert.equal(notAllowed.statusCode, 409);
  assert.equal(notAllowed.json().code, "SSVDOC0004");

  for (const status of [404, 410]) {
    h.upstream.documentsApi.deliveryAcknowledge = errorResponse(status);
    const missing = await post(`/me/deliveries/${DELIVERY}/acknowledge`);
    assert.equal(missing.statusCode, 404, String(status));
    assert.equal(missing.json().code, "SSVDOC0002");
  }

  // Un 200 que no deja la entrega ACKNOWLEDGED es contrato roto.
  h.upstream.documentsApi.deliveryAcknowledge = okData({
    id: DELIVERY,
    status: "READ",
    readAt: READ_AT,
    acknowledgedAt: null,
  });
  assert.equal((await post(`/me/deliveries/${DELIVERY}/acknowledge`)).statusCode, 503);
});

test("acknowledge y open: exigen self_service:read y no aceptan employeeId del cliente", async () => {
  for (const action of ["open", "acknowledge"]) {
    const forbidden = await post(
      `/me/deliveries/${DELIVERY}/${action}`,
      undefined,
      TOKEN_PUNCH_ONLY,
    );
    assert.equal(forbidden.statusCode, 403, action);
    const smuggled = await post(`/me/deliveries/${DELIVERY}/${action}`, {
      employeeId: OTHER_EMPLOYEE,
    });
    assert.equal(smuggled.statusCode, 422, action);
  }
  assert.equal(h.upstream.documentsApiCalls.length, 0);
});

// ───────────────────────────── Sin datos de la entrega en logs ─────────────────────────────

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

test("logs: ni título, ni mensaje, ni nombre de fichero, ni en éxito ni en contrato roto", async () => {
  const output = await captureLogs(async () => {
    await get("/me/deliveries");
    await post(`/me/deliveries/${DELIVERY}/open`);
    await get(`/me/deliveries/${DELIVERY}/content`);
    await post(`/me/deliveries/${DELIVERY}/acknowledge`);
    h.upstream.documentsApi.deliveries = pagedData([deliveryJson({ status: "PENDING" })]);
    await get("/me/deliveries");
  });
  assert.ok(output.length > 0, "el capturador recibió líneas");
  for (const secret of [TITLE, MESSAGE, FILE_NAME]) {
    assert.ok(!output.includes(secret), `el log contiene «${secret}»`);
  }
});
