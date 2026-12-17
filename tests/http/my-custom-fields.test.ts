/**
 * Lote 8.1 (D-8-10, brief § 4.7) — `GET /api/v1/self-service/me/custom-fields` de punta a punta sobre
 * el ensamblado real de Fastify, con dobles de identity/people por red (`tests/support/http-harness.ts`):
 *   - 200: el empleado se resuelve en people con el token del usuario y SOLO ese `employeeId` viaja a
 *     `internal/self-custom-fields` por el canal de confianza (clave de lectura, `x-tenant-id` del
 *     principal, sin token); devuelve `{ items }` con los cinco campos y `Cache-Control: private,
 *     no-store`;
 *   - cualquier query (p. ej. `employeeId` de otro) → 422 `SSVCOM0001` sin tocar people;
 *   - sin ficha vinculada → 404 `SSVSLF0001`; sin `self_service:read` → 403; sin token → 401;
 *   - people interno caído, 401/403 del guard o respuesta fuera de contrato → 503 `SSVSLF0002`, y el log
 *     no lleva ningún valor ni etiqueta de campo.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { transports, type transport } from "winston";

import { API, buildHarness, TEST_SERVICE_KEY, type Harness } from "../support/http-harness";
import { logger } from "../../src/shared/logger/logger";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const OTHER_EMPLOYEE = randomUUID();
const USER = randomUUID();
const TOKEN = "token-campos";
const TOKEN_UNLINKED = "token-campos-sin-ficha";
const TOKEN_NO_READ = "token-campos-sin-permiso";

/** Valores trazables: si aparecen en un log, el test lo detecta. */
const SECRET_VALUE = "valor-personal-trazable-7f3a";
const SECRET_LABEL = "Etiqueta-trazable-91bc";

const FIELDS = [
  { key: "apodo", label: "Apodo", type: "TEXT", value: "Anita", displayValue: "Anita" },
  {
    key: "idiomas",
    label: "Idiomas",
    type: "MULTI_SELECT",
    value: ["es", "en"],
    displayValue: "Español, Inglés",
  },
  { key: "vegano", label: "Vegano", type: "BOOLEAN", value: true, displayValue: "Sí" },
];

const getFields = (query = "", token: string | null = TOKEN) =>
  h.app.inject({
    method: "GET",
    url: `${API}/me/custom-fields${query}`,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });

/** Captura todo el log del proceso (nivel `debug`) mientras corre `run`. */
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

before(async () => {
  h = await buildHarness();
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.principals.set(TOKEN_UNLINKED, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.principals.set(TOKEN_NO_READ, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["self_service:punch"],
  });
  h.upstream.employees.set(TOKEN, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  h.upstream.peopleStatus = null;
  h.upstream.selfCustomFieldsCalls.length = 0;
  h.upstream.selfCustomFields = {
    status: 200,
    body: {
      success: true,
      statusCode: 200,
      // `visibility`/`sensitivity` fuera del contrato del BFF: no deben propagarse.
      data: {
        items: FIELDS.map((field) => ({ ...field, visibility: "SELF", sensitivity: "PII" })),
      },
    },
  };
});

test("200: campos SELF del empleado del token, canal de confianza y no-store", async () => {
  const res = await getFields();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.deepEqual(res.json(), {
    success: true,
    statusCode: 200,
    message: "Campos personalizados obtenidos con éxito.",
    data: { items: FIELDS },
  });
  assert.deepEqual(h.upstream.selfCustomFieldsCalls, [
    {
      path: "/api/v1/people/internal/self-custom-fields",
      query: { employeeId: EMPLOYEE },
      tenantId: TENANT,
      serviceName: "self-service",
      apiKey: TEST_SERVICE_KEY,
      authorization: undefined,
    },
  ]);
});

test("200: lista vacía cuando people no devuelve campos", async () => {
  h.upstream.selfCustomFields = { status: 200, body: { success: true, data: { items: [] } } };
  const res = await getFields();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, { items: [] });
});

for (const query of [
  `?employeeId=${OTHER_EMPLOYEE}`,
  `?employeeId=${EMPLOYEE}`,
  "?visibility=HR",
  "?x=1",
]) {
  test(`422: la query no admite parámetros (${query}) y no se llama a people`, async () => {
    const res = await getFields(query);
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().code, "SSVCOM0001");
    assert.equal(h.upstream.selfCustomFieldsCalls.length, 0);
  });
}

test("404: usuario sin ficha vinculada → SSVSLF0001 sin llamar al canal interno", async () => {
  const res = await getFields("", TOKEN_UNLINKED);
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, "SSVSLF0001");
  assert.equal(h.upstream.selfCustomFieldsCalls.length, 0);
});

test("403 sin self_service:read y 401 sin token, sin llamar al canal interno", async () => {
  const forbidden = await getFields("", TOKEN_NO_READ);
  assert.equal(forbidden.statusCode, 403);
  const anonymous = await getFields("", null);
  assert.equal(anonymous.statusCode, 401);
  assert.equal(h.upstream.selfCustomFieldsCalls.length, 0);
});

test("503: people (/employees/me) caído → SSVSLF0002", async () => {
  h.upstream.peopleStatus = 503;
  const res = await getFields();
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "SSVSLF0002");
  assert.equal(h.upstream.selfCustomFieldsCalls.length, 0);
});

for (const status of [503, 500, 401, 403]) {
  test(`503: el canal interno responde ${String(status)} → SSVSLF0002`, async () => {
    h.upstream.selfCustomFields = {
      status,
      body: { success: false, code: "PPLSVC0001", data: null },
    };
    const res = await getFields();
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "SSVSLF0002");
  });
}

test("503: respuesta fuera de contrato y el log no lleva valores ni etiquetas", async () => {
  h.upstream.selfCustomFields = {
    status: 200,
    body: {
      success: true,
      data: {
        items: [
          {
            key: "apodo",
            label: SECRET_LABEL,
            type: "NUMBER",
            value: SECRET_VALUE,
            displayValue: SECRET_VALUE,
          },
        ],
      },
    },
  };
  let res: Awaited<ReturnType<typeof getFields>> | undefined;
  const logs = await captureLogs(async () => {
    res = await getFields();
  });
  assert.equal(res?.statusCode, 503);
  assert.equal(res?.json().code, "SSVSLF0002");
  assert.equal(JSON.stringify(res?.json()).includes(SECRET_VALUE), false);
  assert.ok(logs.length > 0, "el fallo deja rastro en el log");
  assert.equal(logs.includes(SECRET_VALUE), false, "el log no lleva el valor");
  assert.equal(logs.includes(SECRET_LABEL), false, "el log no lleva la etiqueta");
});

test("200: el log de una petición correcta no lleva valores", async () => {
  h.upstream.selfCustomFields = {
    status: 200,
    body: {
      success: true,
      data: {
        items: [
          {
            key: "apodo",
            label: SECRET_LABEL,
            type: "TEXT",
            value: SECRET_VALUE,
            displayValue: SECRET_VALUE,
          },
        ],
      },
    },
  };
  let status = 0;
  const logs = await captureLogs(async () => {
    status = (await getFields()).statusCode;
  });
  assert.equal(status, 200);
  assert.equal(logs.includes(SECRET_VALUE), false);
  assert.equal(logs.includes(SECRET_LABEL), false);
});
