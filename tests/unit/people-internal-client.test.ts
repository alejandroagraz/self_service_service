/**
 * Lote 8.1 (D-8-10, brief § 4.7) — `PeopleInternalClient.getSelfCustomFields` contra un doble HTTP
 * local.
 *
 *   - Cabeceras de confianza: `x-service-name: self-service`, la clave de LECTURA reutilizada (la misma
 *     que el resto del canal people, sin secreto nuevo) y `x-tenant-id`; nunca el token del usuario.
 *     El `employeeId` viaja SOLO en la query `employeeId` y es exactamente el recibido.
 *   - Respuesta válida: proyecta los cinco campos del contrato (lo demás que traiga people no pasa),
 *     respeta el orden de people y admite los siete tipos con su valor.
 *   - Esquema estricto: una sola fila fuera de contrato (tipo desconocido, valor incoherente con su
 *     tipo, campo obligatorio ausente, `items` que no es lista, cuerpo ilegible) → 503 `SSVSLF0002`,
 *     sin reintento.
 *   - Upstream caído (5xx, con reintento acotado), 401/403 del guard (error de despliegue) y timeout →
 *     503 `SSVSLF0002`.
 *
 * Lote 8.5B: `fillSelfTaskCustomField` (`PUT …/self-tasks/:taskId/custom-field`) con la clave de
 * ESCRITURA y UN solo intento (ni 429, ni 500, ni 502/503/504, ni timeout se reintentan), y el parser
 * estricto de `taskKind`/`customField`/`linked` en `getSelfTasks`.
 */
import "../support/test-env";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AppError } from "../../src/shared/errors/app-error";
import { PeopleInternalClient } from "../../src/shared/infrastructure/http/people-internal-client";

const READ_KEY = "clave-lectura-people";
/** Holgado: con toda la suite en paralelo, la primera conexión puede tardar más de 1 s. */
const TIMEOUT_MS = 2_000;
const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const PATH = "/api/v1/people/internal/self-custom-fields";

interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  /** Cuerpo crudo de la petición (`""` sin cuerpo). */
  readonly body: string;
}

interface Scripted {
  readonly status: number;
  readonly body: unknown;
  readonly delayMs?: number;
}

let server: Server;
let baseUrl: string;
let received: Received[] = [];
let script: (request: Received) => Scripted = () => ({ status: 503, body: null });

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request: Received = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(request);
      const answer = script(request);
      const reply = (): void => {
        if (res.destroyed || res.writableEnded) {
          return;
        }
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
      };
      if (answer.delayMs !== undefined) {
        setTimeout(reply, answer.delayMs);
      } else {
        reply();
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

beforeEach(() => {
  received = [];
});

const client = (timeoutMs = TIMEOUT_MS): PeopleInternalClient =>
  new PeopleInternalClient(baseUrl, READ_KEY, "clave-escritura-people", timeoutMs);

const ok = (items: unknown): Scripted => ({
  status: 200,
  body: { success: true, statusCode: 200, data: { items } },
});

const rejectsUnavailable = async (promise: Promise<unknown>): Promise<void> => {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof AppError && error.code === "SSVSLF0002",
  );
};

const ALL_TYPES = [
  { key: "apodo", label: "Apodo", type: "TEXT", value: "Anita", displayValue: "Anita" },
  {
    key: "bio",
    label: "Biografía",
    type: "LONG_TEXT",
    value: "Texto largo",
    displayValue: "Texto largo",
  },
  { key: "talla", label: "Talla", type: "NUMBER", value: 38.5, displayValue: "38.5" },
  {
    key: "alta_club",
    label: "Alta club",
    type: "DATE",
    value: "2026-01-15",
    displayValue: "2026-01-15",
  },
  { key: "vegano", label: "Vegano", type: "BOOLEAN", value: false, displayValue: "No" },
  { key: "camisa", label: "Camisa", type: "SELECT", value: "M", displayValue: "Mediana" },
  {
    key: "idiomas",
    label: "Idiomas",
    type: "MULTI_SELECT",
    value: ["es", "en"],
    displayValue: "Español, Inglés",
  },
];

test("200: cabeceras de confianza, employeeId exacto en la query y los siete tipos en orden", async () => {
  script = () => ok(ALL_TYPES);
  const fields = await client().getSelfCustomFields(TENANT, EMPLOYEE);
  assert.deepEqual(fields, ALL_TYPES);
  assert.equal(received.length, 1);
  const [request] = received;
  assert.equal(request.method, "GET");
  assert.equal(request.url, `${PATH}?employeeId=${EMPLOYEE}`);
  assert.equal(request.headers["x-service-name"], "self-service");
  assert.equal(request.headers["x-internal-api-key"], READ_KEY);
  assert.equal(request.headers["x-tenant-id"], TENANT);
  assert.equal(request.headers.authorization, undefined, "no se reenvía el token del usuario");
  assert.equal(request.headers["x-employee-id"], undefined);
});

test("200: solo los cinco campos del contrato; lo demás que traiga people no se reenvía", async () => {
  script = () =>
    ok([
      {
        key: "apodo",
        label: "Apodo",
        type: "TEXT",
        value: "Anita",
        displayValue: "Anita",
        visibility: "SELF",
        sensitivity: "PII",
        definitionId: randomUUID(),
      },
    ]);
  const fields = await client().getSelfCustomFields(TENANT, EMPLOYEE);
  assert.equal(fields.length, 1);
  assert.deepEqual(Object.keys(fields[0]), ["key", "label", "type", "value", "displayValue"]);
});

test("200: lista vacía y valor null (admitido por el tipo compartido)", async () => {
  script = () => ok([]);
  assert.deepEqual(await client().getSelfCustomFields(TENANT, EMPLOYEE), []);
  script = () =>
    ok([{ key: "apodo", label: "Apodo", type: "TEXT", value: null, displayValue: "" }]);
  const [field] = await client().getSelfCustomFields(TENANT, EMPLOYEE);
  assert.equal(field.value, null);
});

const VALID = { key: "apodo", label: "Apodo", type: "TEXT", value: "Anita", displayValue: "Anita" };

const BROKEN_BODIES: readonly [string, unknown][] = [
  ["tipo desconocido", { success: true, data: { items: [{ ...VALID, type: "EMAIL" }] } }],
  [
    "NUMBER con texto",
    { success: true, data: { items: [{ ...VALID, type: "NUMBER", value: "3" }] } },
  ],
  [
    "NUMBER no finito",
    { success: true, data: { items: [{ ...VALID, type: "NUMBER", value: "NaN" }] } },
  ],
  [
    "BOOLEAN con texto",
    { success: true, data: { items: [{ ...VALID, type: "BOOLEAN", value: "true" }] } },
  ],
  [
    "DATE sin AAAA-MM-DD",
    { success: true, data: { items: [{ ...VALID, type: "DATE", value: "15/01/2026" }] } },
  ],
  [
    "MULTI_SELECT no lista",
    { success: true, data: { items: [{ ...VALID, type: "MULTI_SELECT", value: "es" }] } },
  ],
  [
    "MULTI_SELECT con número",
    { success: true, data: { items: [{ ...VALID, type: "MULTI_SELECT", value: ["es", 1] }] } },
  ],
  ["TEXT con lista", { success: true, data: { items: [{ ...VALID, value: ["Anita"] }] } }],
  ["sin key", { success: true, data: { items: [{ ...VALID, key: undefined }] } }],
  ["label vacío", { success: true, data: { items: [{ ...VALID, label: "" }] } }],
  ["displayValue no texto", { success: true, data: { items: [{ ...VALID, displayValue: 3 }] } }],
  [
    "sin value",
    { success: true, data: { items: [{ key: "a", label: "A", type: "TEXT", displayValue: "" }] } },
  ],
  [
    "una fila buena y una rota",
    { success: true, data: { items: [VALID, { ...VALID, type: "X" }] } },
  ],
  ["fila que no es objeto", { success: true, data: { items: ["apodo"] } }],
  ["items no es lista", { success: true, data: { items: { apodo: "Anita" } } }],
  ["data es la lista (sin items)", { success: true, data: [VALID] }],
  ["sin envelope", { items: [VALID] }],
];

for (const [name, body] of BROKEN_BODIES) {
  test(`esquema estricto (${name}) → 503 SSVSLF0002 sin reintento`, async () => {
    script = () => ({ status: 200, body });
    await rejectsUnavailable(client().getSelfCustomFields(TENANT, EMPLOYEE));
    assert.equal(received.length, 1, "un fallo de contrato no se reintenta");
  });
}

test("cuerpo ilegible (no JSON) → 503", async () => {
  script = () => ({ status: 200, body: "<html>no es json</html>" });
  await rejectsUnavailable(client().getSelfCustomFields(TENANT, EMPLOYEE));
});

test("people caído (503) → 503 tras el reintento acotado", async () => {
  script = () => ({ status: 503, body: { success: false, code: "PPLCOM0004", data: null } });
  await rejectsUnavailable(client().getSelfCustomFields(TENANT, EMPLOYEE));
  assert.equal(received.length, 3, "reintento transitorio acotado (MAX_TRANSIENT_ATTEMPTS)");
});

for (const status of [400, 401, 403, 404]) {
  test(`${String(status)} del guard o de people → 503 sin reintento (error de despliegue, no del usuario)`, async () => {
    script = () => ({ status, body: { success: false, code: "PPLSVC0001", data: null } });
    await rejectsUnavailable(client().getSelfCustomFields(TENANT, EMPLOYEE));
    assert.equal(received.length, 1);
  });
}

test("timeout → 503", async () => {
  script = () => ({ ...ok([VALID]), delayMs: 400 });
  await rejectsUnavailable(client(100).getSelfCustomFields(TENANT, EMPLOYEE));
});

// ───────────────────────────── Procesos (Lote 8.5A) ─────────────────────────────

const WRITE_KEY = "clave-escritura-people";
const TASK = randomUUID();
const SELF_TASKS = { success: true, data: { instances: [] } };
const TEAM_TASKS = { success: true, data: { members: [] } };
const COMPLETED = {
  success: true,
  data: { taskId: TASK, status: "COMPLETED", instanceStatus: "ACTIVE" },
};

test("procesos: lecturas con la clave de LECTURA y completar con la de ESCRITURA (sin token)", async () => {
  script = (request) => ({
    status: 200,
    body: request.url.startsWith("/api/v1/people/internal/team-tasks")
      ? TEAM_TASKS
      : request.method === "POST"
        ? COMPLETED
        : SELF_TASKS,
  });
  assert.deepEqual(await client().getSelfTasks(TENANT, EMPLOYEE), []);
  assert.deepEqual(await client().getTeamTasks(TENANT, EMPLOYEE), []);
  assert.deepEqual(await client().completeSelfTask(TENANT, EMPLOYEE, TASK, null), {
    taskId: TASK,
    status: "COMPLETED",
    instanceStatus: "ACTIVE",
  });
  assert.deepEqual(
    received.map((r) => [r.method, r.url, r.headers["x-internal-api-key"]]),
    [
      ["GET", `/api/v1/people/internal/self-tasks?employeeId=${EMPLOYEE}`, READ_KEY],
      ["GET", `/api/v1/people/internal/team-tasks?managerEmployeeId=${EMPLOYEE}`, READ_KEY],
      ["POST", `/api/v1/people/internal/self-tasks/${TASK}/complete`, WRITE_KEY],
    ],
  );
  for (const request of received) {
    assert.equal(request.headers["x-service-name"], "self-service");
    assert.equal(request.headers["x-tenant-id"], TENANT);
    assert.equal(request.headers.authorization, undefined);
  }
});

test("procesos: lectura con people caído → 503 tras el reintento acotado", async () => {
  script = () => ({ status: 503, body: { success: false, code: "PPLCOM0004", data: null } });
  await rejectsUnavailable(client().getSelfTasks(TENANT, EMPLOYEE));
  assert.equal(received.length, 3);
});

test("procesos: timeout al completar → 503 con UN solo intento (no idempotente)", async () => {
  script = () => ({ status: 200, body: COMPLETED, delayMs: 400 });
  await rejectsUnavailable(client(100).completeSelfTask(TENANT, EMPLOYEE, TASK, "nota"));
  assert.equal(received.length, 1);
});

test("procesos: timeout de lectura → 503 tras reintentar", async () => {
  script = () => ({ status: 200, body: TEAM_TASKS, delayMs: 400 });
  await rejectsUnavailable(client(100).getTeamTasks(TENANT, EMPLOYEE));
  assert.equal(received.length, 3);
});

test("procesos: 409 PPLPRC0008 de people → mismo código y status, sin reintento", async () => {
  script = () => ({
    status: 409,
    body: { success: false, code: "PPLPRC0008", message: "texto de people", data: null },
  });
  await assert.rejects(
    client().completeSelfTask(TENANT, EMPLOYEE, TASK, null),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === "PPLPRC0008" &&
      error.statusCode === 409 &&
      error.message !== "texto de people",
  );
  assert.equal(received.length, 1);
});

// ───────────────────────────── Lote 8.5B ─────────────────────────────

const FILL_PATH = `/api/v1/people/internal/self-tasks/${TASK}/custom-field`;

test("8.5B fill: PUT con la clave de ESCRITURA, cuerpo { employeeId, value } y sin token", async () => {
  script = () => ({ status: 200, body: COMPLETED });
  for (const value of ["texto", 7, false, ["a", "b"]] as const) {
    received = [];
    assert.deepEqual(await client().fillSelfTaskCustomField(TENANT, EMPLOYEE, TASK, value), {
      taskId: TASK,
      status: "COMPLETED",
      instanceStatus: "ACTIVE",
    });
    assert.equal(received.length, 1);
    const request = received[0];
    assert.equal(request?.method, "PUT");
    assert.equal(request?.url, FILL_PATH);
    assert.equal(request?.headers["x-internal-api-key"], WRITE_KEY);
    assert.equal(request?.headers["x-service-name"], "self-service");
    assert.equal(request?.headers["x-tenant-id"], TENANT);
    assert.equal(request?.headers["content-type"], "application/json");
    assert.equal(request?.headers.authorization, undefined);
    assert.deepEqual(JSON.parse(request?.body ?? "null"), { employeeId: EMPLOYEE, value });
  }
});

for (const status of [429, 500, 502, 503, 504]) {
  test(`8.5B fill: ${String(status)} de people → 503 con UN solo intento`, async () => {
    script = () => ({ status, body: { success: false, code: "PPLCOM0004", data: null } });
    await rejectsUnavailable(client().fillSelfTaskCustomField(TENANT, EMPLOYEE, TASK, "x"));
    assert.equal(received.length, 1);
  });
}

test("8.5B fill: timeout → 503 con UN solo intento", async () => {
  script = () => ({ status: 200, body: COMPLETED, delayMs: 400 });
  await rejectsUnavailable(client(100).fillSelfTaskCustomField(TENANT, EMPLOYEE, TASK, "x"));
  assert.equal(received.length, 1);
});

test("8.5B fill: 409 PPLPRC0012 y 422 PPLCFD0007 → mismo código y status, mensaje del BFF", async () => {
  for (const [status, code] of [
    [409, "PPLPRC0012"],
    [422, "PPLCFD0007"],
    [422, "PPLPRC0013"],
    [404, "PPLPRC0002"],
  ] as const) {
    received = [];
    script = () => ({
      status,
      body: { success: false, code, message: "texto de people con valor-secreto", data: null },
    });
    await assert.rejects(
      client().fillSelfTaskCustomField(TENANT, EMPLOYEE, TASK, "valor-secreto"),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === code &&
        error.statusCode === status &&
        !error.message.includes("valor-secreto"),
    );
    assert.equal(received.length, 1);
  }
});

const MANUAL_TASK = {
  taskId: TASK,
  title: "t",
  description: null,
  dueOn: "2026-12-28",
  status: "OPEN",
  slotTypes: ["SUBJECT"],
  completionRule: "ANY",
  overdue: false,
  taskKind: "MANUAL",
};

const selfTasksWith = (task: unknown): Scripted => ({
  status: 200,
  body: {
    success: true,
    data: {
      instances: [
        {
          instanceId: randomUUID(),
          kind: "ONBOARDING",
          subject: { employeeId: EMPLOYEE, firstName: "A", lastName: "B", departmentName: null },
          tasks: [task],
        },
      ],
    },
  },
});

test("8.5B self-tasks: MANUAL → customField y linked a null; FILL_FIELD con su campo", async () => {
  script = () => selfTasksWith(MANUAL_TASK);
  const [manual] = await client().getSelfTasks(TENANT, EMPLOYEE);
  assert.equal(manual?.tasks[0]?.taskKind, "MANUAL");
  assert.equal(manual?.tasks[0]?.customField, null);
  assert.equal(manual?.tasks[0]?.linked, null);

  const definitionId = randomUUID();
  script = () =>
    selfTasksWith({
      ...MANUAL_TASK,
      taskKind: "FILL_FIELD",
      customField: {
        definitionId: definitionId.toUpperCase(),
        key: "k",
        label: "L",
        type: "MULTI_SELECT",
        required: false,
        options: [{ value: "a", label: "A" }],
      },
    });
  const [field] = await client().getSelfTasks(TENANT, EMPLOYEE);
  assert.deepEqual(field?.tasks[0]?.customField, {
    definitionId,
    key: "k",
    label: "L",
    type: "MULTI_SELECT",
    required: false,
    options: [{ value: "a", label: "A" }],
  });
  assert.equal(field?.tasks[0]?.linked, null);
});

test("8.5B self-tasks: contrato roto en los campos nuevos → 503 sin reintento", async () => {
  for (const task of [
    { ...MANUAL_TASK, taskKind: null },
    { ...MANUAL_TASK, taskKind: "UPLOAD" },
    { ...MANUAL_TASK, taskKind: "SIGNATURE" },
    { ...MANUAL_TASK, taskKind: "FILL_FIELD" },
    { ...MANUAL_TASK, linked: true },
    { ...MANUAL_TASK, status: "LINK_FAILED", taskKind: "DELIVERY", linked: true },
  ]) {
    received = [];
    script = () => selfTasksWith(task);
    await rejectsUnavailable(client().getSelfTasks(TENANT, EMPLOYEE));
    assert.equal(received.length, 1, JSON.stringify(task));
  }
});

test("8.5B self-tasks (B-5): taskKind ausente → MANUAL, sin customField ni linked", async () => {
  const { taskKind: _legacyKind, ...legacyTask } = MANUAL_TASK;
  void _legacyKind;
  script = () => selfTasksWith(legacyTask);
  const [legacy] = await client().getSelfTasks(TENANT, EMPLOYEE);
  assert.equal(legacy?.tasks[0]?.taskKind, "MANUAL");
  assert.equal(legacy?.tasks[0]?.customField, null);
  assert.equal(legacy?.tasks[0]?.linked, null);
  assert.equal(received.length, 1);
});
