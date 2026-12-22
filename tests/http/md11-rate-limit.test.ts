/**
 * HTTP — mini-lote MD-11 (DEC-89) en el BFF:
 *  - D-MD11-3: `/employees/me` lleva la clave de LECTURA de servicio (people la cuenta en `svc:self-service`);
 *  - D-MD11-5: un 429 (o un 500) de people NO se reintenta y sale como 503 `SSVSLF0002`, nunca 500;
 *    502/503/504 sí se reintentan;
 *  - D-MD11-4: límite POR USUARIO del portal tras autenticar (429 `SSVCOM0007`); dos usuarios tras la
 *    misma IP no se bloquean entre sí, y cubre todas las rutas autenticadas.
 *
 * Techos por entorno ANTES de importar `src` (envalid valida al importarse): por usuario = 4, global por
 * IP = 1000 (para que no interfiera: `inject` llega siempre desde 127.0.0.1).
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const USER_MAX = 4;
process.env.PORTAL_USER_RATE_LIMIT_MAX = String(USER_MAX);
process.env.PORTAL_USER_RATE_LIMIT_WINDOW_MS = "60000";
process.env.GLOBAL_RATE_LIMIT_MAX = "1000";

type HarnessModule = typeof import("../support/http-harness");
let harnessModule: HarnessModule;
let h: Awaited<ReturnType<HarnessModule["buildHarness"]>>;

const TENANT = randomUUID();
const TOKEN_A = "token-md11-a";
const TOKEN_B = "token-md11-b";
const TOKEN_C = "token-md11-c";
const TOKEN_D = "token-md11-d";

const profile = (token: string) =>
  h.app.inject({
    method: "GET",
    url: `${harnessModule.API}/me/profile`,
    headers: { authorization: `Bearer ${token}` },
  });

const peopleCalls = (): number =>
  h.upstream.allCalls.filter((c) => c.path === "/api/v1/people/employees/me").length;

before(async () => {
  harnessModule = await import("../support/http-harness");
  h = await harnessModule.buildHarness();
  for (const token of [TOKEN_A, TOKEN_B, TOKEN_C, TOKEN_D]) {
    const userId = randomUUID();
    h.upstream.principals.set(token, {
      userId,
      tenantId: TENANT,
      permissions: ["self_service:read"],
    });
    h.upstream.employees.set(token, { employeeId: randomUUID(), userId, fullName: "Ana Pérez" });
  }
});

beforeEach(() => {
  h.upstream.peopleStatus = null;
  h.upstream.allCalls.length = 0;
});

after(async () => {
  await h.close();
});

test("D-MD11-3: /employees/me lleva la clave de lectura de servicio (y el token del usuario)", async () => {
  const response = await profile(TOKEN_A);
  assert.equal(response.statusCode, 200, response.body);
  const calls = h.upstream.allCalls.filter((c) => c.path === "/api/v1/people/employees/me");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.apiKey, harnessModule.TEST_SERVICE_KEY);
});

test("D-MD11-5: un 429 de people NO se reintenta y sale como 503 SSVSLF0002 (nunca 500)", async () => {
  h.upstream.peopleStatus = 429;
  const response = await profile(TOKEN_B);
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().code, "SSVSLF0002");
  assert.equal(peopleCalls(), 1, "un solo intento: el 429 no se reintenta");
});

test("D-MD11-5: un 500 de people tampoco se reintenta (503 SSVSLF0002)", async () => {
  h.upstream.peopleStatus = 500;
  const response = await profile(TOKEN_B);
  assert.equal(response.statusCode, 503);
  assert.equal(peopleCalls(), 1);
});

test("D-MD11-5: 502/503/504 SÍ se reintentan (3 intentos) antes del 503", async () => {
  for (const status of [502, 503, 504]) {
    h.upstream.allCalls.length = 0;
    h.upstream.peopleStatus = status;
    const response = await profile(TOKEN_C);
    assert.equal(response.statusCode, 503, `status ${String(status)}`);
    assert.equal(peopleCalls(), 3, `status ${String(status)}: reintento interno`);
  }
});

test("unidad: isRetryableStatus solo admite 502, 503 y 504", async () => {
  const { isRetryableStatus } = await import("../../src/shared/infrastructure/http/internal-http");
  for (const status of [502, 503, 504]) {
    assert.equal(isRetryableStatus(status), true, String(status));
  }
  for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 501, 505]) {
    assert.equal(isRetryableStatus(status), false, String(status));
  }
});

test("D-MD11-4: un usuario abusivo recibe 429 SSVCOM0007; otro usuario tras la misma IP sigue pasando", async () => {
  for (let i = 1; i <= USER_MAX; i += 1) {
    const response = await profile(TOKEN_D);
    assert.equal(response.statusCode, 200, `intento ${String(i)}: ${response.body}`);
  }
  const before = peopleCalls();
  const limited = await profile(TOKEN_D);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "SSVCOM0007");
  assert.ok(limited.headers["retry-after"] !== undefined, "lleva Retry-After");
  assert.equal(peopleCalls(), before, "el usuario limitado no llega a people");

  const other = await profile(TOKEN_A);
  assert.equal(other.statusCode, 200, "otro usuario de la misma IP no se ve afectado");
});

test("D-MD11-4: sin token no cuenta en ningún cubo de usuario (401, no 429)", async () => {
  for (let i = 0; i < USER_MAX + 2; i += 1) {
    const response = await h.app.inject({ method: "GET", url: `${harnessModule.API}/me/profile` });
    assert.equal(response.statusCode, 401);
  }
});

test("D-MD11-4: el límite por usuario va al FINAL de la cadena de TODA ruta autenticada", async () => {
  const { isPortalUserRateLimit } =
    await import("../../src/shared/infrastructure/http/middlewares/rate-limit/portal-user-rate-limit");
  const { authenticate, requiredPermissionOf } =
    await import("../../src/shared/infrastructure/http/middlewares/authentication.middleware");
  const { routeInventory } = await import("../../src/shared/infrastructure/http/openapi/openapi");
  let authenticated = 0;
  for (const route of routeInventory(h.app)) {
    const chain: unknown[] = Array.isArray(route.preHandler)
      ? route.preHandler
      : route.preHandler === undefined
        ? []
        : [route.preHandler];
    const authenticates = chain.some(
      (fn) => fn === authenticate || requiredPermissionOf(fn) !== undefined,
    );
    if (!authenticates) {
      continue;
    }
    authenticated += 1;
    assert.ok(
      isPortalUserRateLimit(chain[chain.length - 1]),
      `${String(route.method)} ${route.url}: termina en el límite por usuario`,
    );
    assert.equal(chain.filter(isPortalUserRateLimit).length, 1, `${route.url}: una sola vez`);
  }
  assert.ok(authenticated >= 20, `rutas autenticadas inspeccionadas: ${String(authenticated)}`);
});
