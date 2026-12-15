/**
 * Lote 7.1 (BJ-162, D-5 d; guardian C-22): la participación eNPS (`POST /me/enps/:campaignId`) no deja
 * rastro con su ruta en el log del BFF.
 *
 *  - Cada plantilla de `SENSITIVE_ROUTES` existe entre las rutas registradas: un renombrado de la ruta
 *    rompe este test en vez de desactivar la protección en silencio.
 *  - Con un capturador de winston (nivel `debug`): el envío (201), el 401, el 409 de talent, el 422 de
 *    validación, el 400 de JSON roto, el 404 con barra final y el 503 (talent caído, `quiet`) NO dejan
 *    ni el log `request` ni ninguna línea con la ruta o con el `campaignId`. Otra ruta (`GET /me/enps`)
 *    SÍ deja su `request`.
 *  - El 5xx no controlado (error que no es `AppError`) sale con `route`, `method` y `errorCode`, sin
 *    URL, mensaje ni pila.
 *
 *  - talent inalcanzable (conexión cortada) o sin respuesta en plazo: el cliente de talent registra
 *    `step`, `retryable` y `errorName`, nunca el mensaje de `fetchOnce` (cita la URL con el id de la
 *    campaña; guardian F-1). Ninguna línea contiene el `campaignId` ni `/enps/`.
 *
 * Residual conocido (aceptado, D-5 d): cuando talent falla (5xx, red o plazo), `talent-client.ts`
 * registra `step: SUBMIT_STEP` en `error`: marca temporal del paso, sin ruta concreta ni campaña.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import Fastify from "fastify";
import { transports, type transport } from "winston";

import { API, buildHarness, type Harness } from "../support/http-harness";
import { logger } from "../../src/shared/logger/logger";
import { API_PREFIX } from "../../src/shared/infrastructure/http/app";
import { registerErrorHandler } from "../../src/shared/infrastructure/http/error-handler";
import {
  SENSITIVE_ROUTE_LABEL,
  SENSITIVE_ROUTES,
} from "../../src/shared/infrastructure/http/sensitive-routes";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const USER = randomUUID();
const CAMPAIGN = randomUUID();
const TOKEN = "token-enps-sensible";
const ENPS_PATH = "/me/enps/";

const CREATED = { status: 201, body: { success: true, statusCode: 201, data: {} } };
const talentError = (status: number, code: string) => ({
  status,
  body: { success: false, statusCode: status, code, message: "error de talent", data: null },
});

before(async () => {
  h = await buildHarness();
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch"],
  });
  h.upstream.employees.set(TOKEN, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
  h.upstream.talent.pending = {
    status: 200,
    body: { success: true, statusCode: 200, data: { campaigns: [] } },
  };
});

after(async () => {
  await h.close();
});

/** Captura TODO el log del proceso (nivel `debug`) mientras corre `run`; devuelve las líneas JSON. */
const captureLogs = async (run: () => Promise<void>): Promise<Record<string, unknown>[]> => {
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
  return chunks
    .join("")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
};

const submit = (payload: string, campaignId = CAMPAIGN, token: string | null = TOKEN) =>
  h.app.inject({
    method: "POST",
    url: `${API}/me/enps/${campaignId}`,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    payload,
  });

test("C-22: cada plantilla sensible existe entre las rutas registradas (con el prefijo real)", () => {
  assert.ok(SENSITIVE_ROUTES.length > 0);
  for (const route of SENSITIVE_ROUTES) {
    assert.ok(route.url.startsWith(`${API_PREFIX}/`), route.url);
    assert.equal(
      h.app.hasRoute({ method: route.method, url: route.url }),
      true,
      `${route.method} ${route.url} debe estar registrada`,
    );
  }
});

test("BJ-162: la ruta eNPS no deja `request` ni 4xx con la ruta o el campaignId; otra ruta sí", async () => {
  const statuses: number[] = [];
  const lines = await captureLogs(async () => {
    h.upstream.talent.responses = CREATED;
    statuses.push((await submit(JSON.stringify({ score: 9 }))).statusCode);
    statuses.push((await submit(JSON.stringify({ score: 9 }), CAMPAIGN, null)).statusCode);
    h.upstream.talent.responses = talentError(409, "TALENP0005");
    statuses.push((await submit(JSON.stringify({ score: 9 }))).statusCode);
    statuses.push((await submit(JSON.stringify({ score: 42 }))).statusCode);
    statuses.push((await submit(`{"score": 9, "comment": "sin cerrar`)).statusCode);
    statuses.push((await submit(JSON.stringify({ score: 9 }), `${CAMPAIGN}/`)).statusCode);
    h.upstream.talent.responses = talentError(500, "TALCOM0004");
    statuses.push((await submit(JSON.stringify({ score: 9 }))).statusCode);
    // Otra ruta: su `request` sí se registra.
    const other = await h.app.inject({
      method: "GET",
      url: `${API}/me/enps`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    statuses.push(other.statusCode);
  });
  assert.deepEqual(statuses, [201, 401, 409, 422, 400, 404, 503, 200]);

  const all = JSON.stringify(lines);
  assert.equal(all.includes(CAMPAIGN), false, "el campaignId no aparece en el log");
  assert.equal(all.includes(ENPS_PATH), false, "la ruta de envío no aparece en el log");

  const requests = lines.filter((line) => line.message === "request");
  assert.equal(
    requests.some((line) => line.method === "POST"),
    false,
    "ningún `request` del envío eNPS",
  );
  assert.ok(
    requests.some((line) => line.method === "GET" && line.url === `${API}/me/enps`),
    "la otra ruta sí deja su `request`",
  );

  // El 503 (`SSVSLF0002`) es `quiet`: el manejador no deja línea. Solo queda el residual conocido del
  // cliente de talent (`step`, estado y código de talent; sin ruta concreta ni campaña).
  assert.equal(lines.filter((line) => line.route === SENSITIVE_ROUTE_LABEL).length, 0);
  const residual = lines.filter((line) => line.step === "talent:submitEnpsResponse");
  assert.equal(residual.length, 1);
  assert.equal("url" in residual[0], false);
});

test("BJ-162 (F-1): talent inalcanzable o sin respuesta en plazo → 503 sin campaignId ni /enps/ en el log", async () => {
  const statuses: number[] = [];
  const lines = await captureLogs(async () => {
    h.upstream.talent.responses = { ...CREATED, dropConnection: true };
    statuses.push((await submit(JSON.stringify({ score: 9 }))).statusCode);
    h.upstream.talent.responses = { ...CREATED, delayMs: 2_500 };
    statuses.push((await submit(JSON.stringify({ score: 9 }))).statusCode);
  });
  h.upstream.talent.responses = CREATED;
  assert.deepEqual(statuses, [503, 503]);

  const all = JSON.stringify(lines);
  assert.equal(all.includes(CAMPAIGN), false, "el campaignId no aparece en el log");
  assert.equal(all.includes("/enps/"), false, "ninguna ruta eNPS en el log");
  const failures = lines.filter((line) => line.step === "talent:submitEnpsResponse");
  assert.equal(failures.length, 2);
  for (const line of failures) {
    assert.equal(line.retryable, true);
    assert.equal("reason" in line, false);
  }
});

test("BJ-162: un 5xx no controlado en la ruta eNPS sale sin URL, mensaje ni pila", async () => {
  const [route] = SENSITIVE_ROUTES;
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  app.route({
    method: route.method,
    url: route.url,
    handler: (request) => {
      const error = new Error(`fallo en ${request.url}`) as Error & { code: string };
      error.code = "E_TEST_BOOM";
      throw error;
    },
  });
  await app.ready();
  const url = route.url.replace(":campaignId", CAMPAIGN);
  try {
    const lines = await captureLogs(async () => {
      const res = await app.inject({ method: route.method, url });
      assert.equal(res.statusCode, 500);
    });
    const all = JSON.stringify(lines);
    assert.equal(all.includes(CAMPAIGN), false);
    assert.equal(all.includes(ENPS_PATH), false);
    const errors = lines.filter((line) => line.level === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].route, SENSITIVE_ROUTE_LABEL);
    assert.equal(errors[0].method, "POST");
    assert.equal(errors[0].errorCode, "E_TEST_BOOM");
    assert.equal("url" in errors[0], false);
    assert.equal("stack" in errors[0], false);
  } finally {
    await app.close();
  }
});
