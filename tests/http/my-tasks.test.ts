/**
 * Lote 8.5A (brief común § 4.2 y § 4.3) — tareas de procesos del portal de punta a punta sobre el
 * ensamblado real de Fastify, con dobles de identity/people por red (`tests/support/http-harness.ts`):
 *   - `GET /me/tasks` (`self_service:read`): el empleado se resuelve en people con el token del usuario
 *     y SOLO ese `employeeId` viaja a `internal/self-tasks` (clave de LECTURA, `x-tenant-id` del
 *     principal, sin token); proyección estricta y `Cache-Control: private, no-store`;
 *   - `POST /me/tasks/:taskId/complete` (`self_service:read`): clave de ESCRITURA, cuerpo
 *     `{ employeeId, note? }` con el `employeeId` del servidor; un `employeeId` del cliente, una nota
 *     inválida o un parámetro de query → 422 sin tocar people; rechazos de people propagados con su
 *     código (404/409/422) y UN solo intento;
 *   - `GET /me/team-tasks` (`team:read`): `managerEmployeeId` del servidor, 403 sin `team:read`;
 *   - 401 sin token, 403 sin permiso, 404 sin ficha, 503 con people caído o fuera de contrato; el log
 *     nunca lleva títulos, descripciones, notas ni nombres.
 *
 * Lote 8.5B (brief común § 4.2 y § 4.3):
 *   - `GET /me/tasks` pasa `taskKind`, `customField` (solo `FILL_FIELD`) y `linked` (solo
 *     `SIGNATURE`/`DELIVERY`) con validación ESTRICTA (fuera de contrato → 503);
 *   - `PUT /me/tasks/:taskId/custom-field` `{ value }`: clave de ESCRITURA, `employeeId` del servidor,
 *     UN solo intento (ni 429 ni 500 se reintentan), rechazos de people propagados, `null` → 422 sin
 *     tocar people, limitador de acción 30/min por usuario; el valor nunca llega al log.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { transports, type transport } from "winston";

import {
  API,
  buildHarness,
  okData,
  peopleError,
  TEST_SERVICE_KEY,
  TEST_TIME_WRITE_KEY,
  type Harness,
} from "../support/http-harness";
import { logger } from "../../src/shared/logger/logger";

let h: Harness;

const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const OTHER_EMPLOYEE = randomUUID();
const USER = randomUUID();
const TASK = randomUUID();
const INSTANCE = randomUUID();
const SUBJECT = randomUUID();
const TOKEN = "token-tareas";
const TOKEN_UNLINKED = "token-tareas-sin-ficha";
const TOKEN_NO_READ = "token-tareas-sin-permiso";
const TOKEN_MANAGER = "token-tareas-supervisor";
const MANAGER_EMPLOYEE = randomUUID();

/** Textos trazables: si aparecen en un log, el test lo detecta. */
const SECRET_TITLE = "Titulo-trazable-4c1d";
const SECRET_DESCRIPTION = "Descripcion-trazable-88aa";
const SECRET_NOTE = "Nota-trazable-0b7e";
const SECRET_NAME = "Nombre-trazable-5e2f";
const SECRET_VALUE = "Valor-trazable-9d3a";
const SECRET_FIELD_LABEL = "Etiqueta-trazable-71c0";
const TOKEN_LIMIT = "token-tareas-limite";
const FIELD_TASK = randomUUID();
const SIGNATURE_TASK = randomUUID();
const DELIVERY_TASK = randomUUID();
const DEFINITION = randomUUID();

const TASK_JSON = {
  taskId: TASK,
  title: SECRET_TITLE,
  description: SECRET_DESCRIPTION,
  dueOn: "2026-12-28",
  status: "OPEN",
  slotTypes: ["EMPLOYEE", "POOL"],
  completionRule: "ANY",
  overdue: false,
  taskKind: "MANUAL",
};

/** Lo que devuelve el BFF por una tarea `MANUAL`: `customField` y `linked` siempre presentes a `null`. */
const TASK_VIEW = { ...TASK_JSON, customField: null, linked: null };

const CUSTOM_FIELD_JSON = {
  definitionId: DEFINITION,
  key: "talla_camisa",
  label: SECRET_FIELD_LABEL,
  type: "SELECT",
  required: true,
  options: [
    { value: "s", label: "S" },
    { value: "m", label: "M" },
  ],
};

const FIELD_TASK_JSON = {
  ...TASK_JSON,
  taskId: FIELD_TASK,
  slotTypes: ["SUBJECT"],
  taskKind: "FILL_FIELD",
  customField: CUSTOM_FIELD_JSON,
};
const SIGNATURE_TASK_JSON = {
  ...TASK_JSON,
  taskId: SIGNATURE_TASK,
  taskKind: "SIGNATURE",
  linked: true,
};
const DELIVERY_TASK_JSON = {
  ...TASK_JSON,
  taskId: DELIVERY_TASK,
  taskKind: "DELIVERY",
  linked: false,
};

const INSTANCE_JSON = {
  instanceId: INSTANCE,
  kind: "ONBOARDING",
  subject: {
    employeeId: SUBJECT,
    firstName: SECRET_NAME,
    lastName: "Gómez",
    departmentName: null,
  },
  tasks: [TASK_JSON],
};

const TEAM_JSON = {
  members: [
    {
      employeeId: SUBJECT,
      firstName: SECRET_NAME,
      lastName: "Gómez",
      processes: [
        {
          instanceId: INSTANCE,
          kind: "OFFBOARDING",
          progressPercent: 50,
          overdueTasks: 1,
          nextDueOn: "2026-12-30",
        },
      ],
    },
  ],
};

const inject = (
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string | null = TOKEN,
  payload?: unknown,
) =>
  h.app.inject({
    method,
    url: `${API}${path}`,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

const complete = (payload: unknown = {}, taskId = TASK, token: string | null = TOKEN) =>
  inject("POST", `/me/tasks/${taskId}/complete`, token, payload);

/**
 * Cada test estrena usuario (mismo empleado `EMPLOYEE`): el limitador de acción de la ruta cuenta
 * también los 422, y un usuario compartido agotaría su cupo de 30/min entre tests.
 */
let fillToken = TOKEN;

const freshFillToken = (): string => {
  const token = `token-relleno-${randomUUID()}`;
  const userId = randomUUID();
  h.upstream.principals.set(token, {
    userId,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.employees.set(token, { employeeId: EMPLOYEE, userId, fullName: "Ana Pérez" });
  return token;
};

const fill = (payload: unknown, taskId = FIELD_TASK, token: string | null = fillToken) =>
  inject("PUT", `/me/tasks/${taskId}/custom-field`, token, payload);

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
    permissions: ["self_service:read", "team:read"],
  });
  h.upstream.principals.set(TOKEN_NO_READ, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["self_service:punch"],
  });
  h.upstream.principals.set(TOKEN_MANAGER, {
    userId: randomUUID(),
    tenantId: TENANT,
    permissions: ["team:read"],
  });
  h.upstream.employees.set(TOKEN, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
  const limitUser = randomUUID();
  h.upstream.principals.set(TOKEN_LIMIT, {
    userId: limitUser,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.employees.set(TOKEN_LIMIT, {
    employeeId: randomUUID(),
    userId: limitUser,
    fullName: "Límite",
  });
  h.upstream.employees.set(TOKEN_NO_READ, {
    employeeId: OTHER_EMPLOYEE,
    userId: randomUUID(),
    fullName: "Otro",
  });
  h.upstream.employees.set(TOKEN_MANAGER, {
    employeeId: MANAGER_EMPLOYEE,
    userId: randomUUID(),
    fullName: "Jefa",
  });
});

after(async () => {
  await h.close();
});

beforeEach(() => {
  h.upstream.peopleStatus = null;
  h.upstream.processTaskCalls.length = 0;
  h.upstream.processTasks = {
    // `internalNote`/`templateId` fuera del contrato del BFF: no deben propagarse.
    selfTasks: okData({
      instances: [
        {
          ...INSTANCE_JSON,
          templateId: randomUUID(),
          tasks: [{ ...TASK_JSON, internalNote: "x" }],
        },
      ],
    }),
    complete: (taskId) =>
      okData({ taskId, status: "COMPLETED", instanceStatus: "ACTIVE", completedByUserId: USER }),
    teamTasks: okData(TEAM_JSON),
    fillField: (taskId) =>
      okData({ taskId, status: "COMPLETED", instanceStatus: "ACTIVE", completedByUserId: USER }),
  };
  fillToken = freshFillToken();
});

// ───────────────────────────── GET /me/tasks ─────────────────────────────

test("GET /me/tasks 200: tareas del empleado del token, clave de lectura, proyección y no-store", async () => {
  const res = await inject("GET", "/me/tasks");
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.deepEqual(res.json(), {
    success: true,
    statusCode: 200,
    message: "Tareas obtenidas.",
    data: { instances: [{ ...INSTANCE_JSON, tasks: [TASK_VIEW] }] },
  });
  assert.equal(h.upstream.processTaskCalls.length, 1);
  const call = h.upstream.processTaskCalls[0];
  assert.equal(call?.method, "GET");
  assert.equal(call?.path, "/api/v1/people/internal/self-tasks");
  assert.deepEqual(call?.query, { employeeId: EMPLOYEE });
  assert.equal(call?.tenantId, TENANT);
  assert.equal(call?.serviceName, "self-service");
  assert.equal(call?.apiKey, TEST_SERVICE_KEY);
  assert.equal(call?.authorization, undefined);
  assert.equal(call?.actingUserId, undefined);
});

test("GET /me/tasks: cualquier query (employeeId ajeno) → 422 sin llamar a people", async () => {
  const res = await inject("GET", `/me/tasks?employeeId=${OTHER_EMPLOYEE}`);
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().code, "SSVCOM0001");
  assert.equal(h.upstream.processTaskCalls.length, 0);
});

test("GET /me/tasks: sin token → 401; sin self_service:read → 403; sin ficha → 404", async () => {
  assert.equal((await inject("GET", "/me/tasks", null)).statusCode, 401);
  const forbidden = await inject("GET", "/me/tasks", TOKEN_NO_READ);
  assert.equal(forbidden.statusCode, 403);
  assert.equal(forbidden.json().code, "SSVCOM0003");
  const managerOnly = await inject("GET", "/me/tasks", TOKEN_MANAGER);
  assert.equal(managerOnly.statusCode, 403);
  const unlinked = await inject("GET", "/me/tasks", TOKEN_UNLINKED);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.processTaskCalls.length, 0);
});

test("GET /me/tasks: people caído, clave rechazada o contrato roto → 503 sin textos en el log", async () => {
  const broken = okData({
    instances: [{ ...INSTANCE_JSON, tasks: [{ ...TASK_JSON, slotTypes: ["BOSS"] }] }],
  });
  const missingTitle = okData({
    instances: [{ ...INSTANCE_JSON, tasks: [{ ...TASK_JSON, title: undefined }] }],
  });
  const logs = await captureLogs(async () => {
    for (const response of [
      peopleError(503, "PPLCOM0004"),
      peopleError(401, "PPLSVC0001"),
      peopleError(404, "PPLCOM0006"),
      broken,
      missingTitle,
      okData({ items: [] }),
    ]) {
      h.upstream.processTasks.selfTasks = response;
      const res = await inject("GET", "/me/tasks");
      assert.equal(res.statusCode, 503, JSON.stringify(response.body));
      assert.equal(res.json().code, "SSVSLF0002");
    }
  });
  for (const secret of [SECRET_TITLE, SECRET_DESCRIPTION, SECRET_NAME]) {
    assert.equal(logs.includes(secret), false, `el log contiene ${secret}`);
  }
});

test("GET /me/tasks: sin tareas → instances vacío", async () => {
  h.upstream.processTasks.selfTasks = okData({ instances: [] });
  const res = await inject("GET", "/me/tasks");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, { instances: [] });
});

// ───────────────────────────── POST /me/tasks/:taskId/complete ─────────────────────────────

test("POST complete 200: clave de ESCRITURA, employeeId del servidor y nota recortada", async () => {
  const logs = await captureLogs(async () => {
    const res = await complete({ note: `  ${SECRET_NOTE}  ` });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      success: true,
      statusCode: 200,
      message: "Tarea completada.",
      data: { taskId: TASK, status: "COMPLETED", instanceStatus: "ACTIVE" },
    });
  });
  assert.equal(h.upstream.processTaskCalls.length, 1);
  const call = h.upstream.processTaskCalls[0];
  assert.equal(call?.method, "POST");
  assert.equal(call?.path, `/api/v1/people/internal/self-tasks/${TASK}/complete`);
  assert.deepEqual(call?.body, { employeeId: EMPLOYEE, note: SECRET_NOTE });
  assert.equal(call?.apiKey, TEST_TIME_WRITE_KEY);
  assert.notEqual(call?.apiKey, TEST_SERVICE_KEY);
  assert.equal(call?.tenantId, TENANT);
  assert.equal(call?.serviceName, "self-service");
  assert.equal(call?.authorization, undefined);
  assert.equal(logs.includes(SECRET_NOTE), false, "el log contiene la nota");
});

test("POST complete: sin nota, nota vacía o null → el cuerpo a people solo lleva employeeId", async () => {
  for (const payload of [{}, { note: "   " }, { note: null }]) {
    h.upstream.processTaskCalls.length = 0;
    const res = await complete(payload);
    assert.equal(res.statusCode, 200, JSON.stringify(payload));
    assert.deepEqual(h.upstream.processTaskCalls[0]?.body, { employeeId: EMPLOYEE });
  }
});

test("POST complete: employeeId del cliente, nota inválida, taskId no UUID o query → 422 sin llamar a people", async () => {
  const cases: { readonly path?: string; readonly payload: unknown }[] = [
    { payload: { employeeId: OTHER_EMPLOYEE } },
    { payload: { note: "ok", employeeId: OTHER_EMPLOYEE } },
    { payload: { note: "x".repeat(501) } },
    { payload: { note: `linea\u0000rota` } },
    { payload: { note: 42 } },
    { payload: { slotId: randomUUID() } },
    { path: `/me/tasks/no-es-uuid/complete`, payload: {} },
    { path: `/me/tasks/${TASK}/complete?employeeId=${OTHER_EMPLOYEE}`, payload: {} },
  ];
  const logs = await captureLogs(async () => {
    for (const { path, payload } of cases) {
      const res = await inject("POST", path ?? `/me/tasks/${TASK}/complete`, TOKEN, payload);
      assert.equal(res.statusCode, 422, JSON.stringify({ path, payload }));
      assert.equal(res.json().code, "SSVCOM0001");
      assert.equal(JSON.stringify(res.json()).includes("rota"), false);
    }
  });
  assert.equal(h.upstream.processTaskCalls.length, 0);
  assert.equal(logs.includes("linea"), false);
});

test("POST complete: nota de 500 caracteres y saltos de línea → se acepta", async () => {
  const note = `${"a".repeat(490)}\nb\r\nc`;
  const res = await complete({ note });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(h.upstream.processTaskCalls[0]?.body, { employeeId: EMPLOYEE, note });
});

test("POST complete: sin token → 401; sin self_service:read (solo team:read) → 403; sin ficha → 404", async () => {
  assert.equal((await complete({}, TASK, null)).statusCode, 401);
  const noRead = await complete({}, TASK, TOKEN_NO_READ);
  assert.equal(noRead.statusCode, 403);
  assert.equal(noRead.json().code, "SSVCOM0003");
  assert.equal((await complete({}, TASK, TOKEN_MANAGER)).statusCode, 403);
  const unlinked = await complete({}, TASK, TOKEN_UNLINKED);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.processTaskCalls.length, 0);
});

test("POST complete: rechazos de people propagados con su código y status (mensaje del BFF)", async () => {
  const cases: readonly {
    readonly upstream: { status: number; code: string };
    readonly status: number;
    readonly code: string;
    readonly message?: string;
  }[] = [
    {
      upstream: { status: 404, code: "PPLPRC0002" },
      status: 404,
      code: "PPLPRC0002",
      message: "La tarea no existe o no está asignada a usted.",
    },
    {
      upstream: { status: 409, code: "PPLPRC0008" },
      status: 409,
      code: "PPLPRC0008",
      message: "La tarea ya no admite esta acción en su estado actual.",
    },
    // Código de dominio que el catálogo del BFF no conoce: mismo código y status, mensaje genérico.
    { upstream: { status: 409, code: "PPLPRC0007" }, status: 409, code: "PPLPRC0007" },
    { upstream: { status: 404, code: "PPLEMP0001" }, status: 404, code: "PPLEMP0001" },
    { upstream: { status: 422, code: "PPLPRC0011" }, status: 422, code: "PPLPRC0011" },
    // Validación transversal de people → la del BFF.
    { upstream: { status: 422, code: "PPLCOM0001" }, status: 422, code: "SSVCOM0001" },
  ];
  for (const { upstream, status, code, message } of cases) {
    h.upstream.processTaskCalls.length = 0;
    h.upstream.processTasks.complete = peopleError(upstream.status, upstream.code, [
      { field: "note", issue: SECRET_NOTE },
    ]);
    const res = await complete({ note: SECRET_NOTE });
    assert.equal(res.statusCode, status, upstream.code);
    const body = res.json();
    assert.equal(body.code, code);
    assert.notEqual(body.message, "error de people");
    if (message !== undefined) {
      assert.equal(body.message, message);
    }
    assert.deepEqual(body.errors, []);
    assert.equal(h.upstream.processTaskCalls.length, 1, "un solo intento");
  }
});

test("POST complete: 5xx, clave rechazada (401/403), ruta inexistente o contrato roto → 503 y un solo intento", async () => {
  const cases = [
    peopleError(503, "PPLCOM0004"),
    peopleError(500, "PPLCOM0004"),
    peopleError(401, "PPLSVC0001"),
    peopleError(403, "PPLCOM0003"),
    peopleError(404, "PPLCOM0006"),
    { status: 404, body: { success: false } },
    okData({ taskId: randomUUID(), status: "COMPLETED", instanceStatus: "ACTIVE" }),
    okData({ taskId: TASK, status: "DONE", instanceStatus: "ACTIVE" }),
  ];
  for (const response of cases) {
    h.upstream.processTaskCalls.length = 0;
    h.upstream.processTasks.complete = response;
    const res = await complete({});
    assert.equal(res.statusCode, 503, JSON.stringify(response.body));
    assert.equal(res.json().code, "SSVSLF0002");
    assert.equal(h.upstream.processTaskCalls.length, 1, "sin reintento");
  }
});

// ───────────────────────────── GET /me/team-tasks ─────────────────────────────

test("GET /me/team-tasks 200 con team:read: managerEmployeeId del servidor y clave de lectura", async () => {
  const res = await inject("GET", "/me/team-tasks", TOKEN_MANAGER);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.deepEqual(res.json(), {
    success: true,
    statusCode: 200,
    message: "Procesos del equipo obtenidos.",
    data: TEAM_JSON,
  });
  const call = h.upstream.processTaskCalls[0];
  assert.equal(call?.path, "/api/v1/people/internal/team-tasks");
  assert.deepEqual(call?.query, { managerEmployeeId: MANAGER_EMPLOYEE });
  assert.equal(call?.apiKey, TEST_SERVICE_KEY);
  assert.equal(call?.tenantId, TENANT);
  assert.equal(call?.authorization, undefined);
});

test("GET /me/team-tasks: sin team:read (solo self_service:read) → 403; sin token → 401", async () => {
  const res = await inject("GET", "/me/team-tasks", TOKEN);
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "SSVCOM0003");
  assert.equal((await inject("GET", "/me/team-tasks", null)).statusCode, 401);
  assert.equal(h.upstream.processTaskCalls.length, 0);
});

test("GET /me/team-tasks: managerEmployeeId del cliente → 422; sin ficha → 404; caído o roto → 503", async () => {
  const query = await inject(
    "GET",
    `/me/team-tasks?managerEmployeeId=${OTHER_EMPLOYEE}`,
    TOKEN_MANAGER,
  );
  assert.equal(query.statusCode, 422);
  assert.equal(h.upstream.processTaskCalls.length, 0);
  const unlinked = await inject("GET", "/me/team-tasks", TOKEN_UNLINKED);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  for (const response of [
    peopleError(503, "PPLCOM0004"),
    okData({ members: [{ ...TEAM_JSON.members[0], processes: [{ instanceId: INSTANCE }] }] }),
    okData({
      members: [
        {
          ...TEAM_JSON.members[0],
          processes: [{ ...TEAM_JSON.members[0]?.processes[0], progressPercent: 101 }],
        },
      ],
    }),
  ]) {
    h.upstream.processTasks.teamTasks = response;
    const res = await inject("GET", "/me/team-tasks", TOKEN_MANAGER);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "SSVSLF0002");
  }
});

// ───────────────────────────── Lote 8.5B: tareas tipadas ─────────────────────────────

const typedInstance = (tasks: readonly unknown[]) =>
  okData({ instances: [{ ...INSTANCE_JSON, tasks }] });

test("GET /me/tasks 8.5B: taskKind, customField (FILL_FIELD) y linked (SIGNATURE/DELIVERY) proyectados", async () => {
  h.upstream.processTasks.selfTasks = typedInstance([
    TASK_JSON,
    // Campo extra dentro de customField y de una opción: no deben propagarse.
    {
      ...FIELD_TASK_JSON,
      customField: {
        ...CUSTOM_FIELD_JSON,
        sensitivity: "INTERNAL",
        options: [
          { value: "s", label: "S", active: true },
          { value: "m", label: "M" },
        ],
      },
    },
    SIGNATURE_TASK_JSON,
    // `customField: null` y `linked` ausente en tareas que no los usan: se admite.
    { ...DELIVERY_TASK_JSON, customField: null },
    {
      ...TASK_JSON,
      taskId: randomUUID(),
      taskKind: "FILL_FIELD",
      customField: { ...CUSTOM_FIELD_JSON, type: "TEXT", options: null },
      linked: null,
    },
  ]);
  const res = await inject("GET", "/me/tasks");
  assert.equal(res.statusCode, 200);
  const tasks = res.json().data.instances[0].tasks as Record<string, unknown>[];
  assert.deepEqual(tasks[0], TASK_VIEW);
  assert.deepEqual(tasks[1], { ...FIELD_TASK_JSON, linked: null });
  assert.deepEqual(tasks[2], { ...SIGNATURE_TASK_JSON, customField: null });
  assert.deepEqual(tasks[3], { ...DELIVERY_TASK_JSON, customField: null });
  assert.deepEqual(tasks[4]?.customField, { ...CUSTOM_FIELD_JSON, type: "TEXT", options: [] });
  assert.equal(tasks[4]?.linked, null);
});

test("GET /me/tasks 8.5B: tipos nuevos fuera de contrato → 503 sin etiquetas en el log", async () => {
  const brokenTasks: readonly unknown[] = [
    { ...TASK_JSON, taskKind: null },
    { ...TASK_JSON, taskKind: "UPLOAD" },
    // `status` sigue cerrado a 3: LINK_FAILED es un subestado de people, nunca un estado.
    { ...SIGNATURE_TASK_JSON, status: "LINK_FAILED" },
    { ...FIELD_TASK_JSON, customField: undefined },
    { ...FIELD_TASK_JSON, customField: null },
    { ...TASK_JSON, customField: CUSTOM_FIELD_JSON },
    { ...TASK_JSON, linked: false },
    { ...FIELD_TASK_JSON, linked: true },
    { ...SIGNATURE_TASK_JSON, linked: undefined },
    { ...DELIVERY_TASK_JSON, linked: "true" },
    { ...SIGNATURE_TASK_JSON, customField: CUSTOM_FIELD_JSON },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, definitionId: "no-uuid" } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, type: "FILE" } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, required: "yes" } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, key: "" } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, label: undefined } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, options: [] } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, options: undefined } },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, options: [{ value: "s" }] } },
    {
      ...FIELD_TASK_JSON,
      customField: { ...CUSTOM_FIELD_JSON, options: [{ value: "", label: "x" }] },
    },
    { ...FIELD_TASK_JSON, customField: { ...CUSTOM_FIELD_JSON, type: "NUMBER" } },
    {
      ...FIELD_TASK_JSON,
      customField: {
        ...CUSTOM_FIELD_JSON,
        options: Array.from({ length: 101 }, (_, i) => ({ value: `v${String(i)}`, label: "x" })),
      },
    },
  ];
  const logs = await captureLogs(async () => {
    for (const task of brokenTasks) {
      h.upstream.processTasks.selfTasks = typedInstance([task]);
      const res = await inject("GET", "/me/tasks");
      assert.equal(res.statusCode, 503, JSON.stringify(task));
      assert.equal(res.json().code, "SSVSLF0002");
    }
  });
  for (const secret of [SECRET_FIELD_LABEL, SECRET_TITLE, "talla_camisa"]) {
    assert.equal(logs.includes(secret), false, `el log contiene ${secret}`);
  }
});

// ───────────────────────────── PUT /me/tasks/:taskId/custom-field ─────────────────────────────

test("PUT custom-field 200: clave de ESCRITURA, employeeId del servidor y valor tal cual; sin valor en el log", async () => {
  const values: readonly unknown[] = [
    SECRET_VALUE,
    42.5,
    0,
    false,
    true,
    ["s", "m"],
    [],
    "2026-12-31",
    "",
  ];
  const logs = await captureLogs(async () => {
    for (const value of values) {
      h.upstream.processTaskCalls.length = 0;
      const res = await fill({ value });
      assert.equal(res.statusCode, 200, JSON.stringify(value));
      assert.deepEqual(res.json(), {
        success: true,
        statusCode: 200,
        message: "Campo guardado y tarea completada.",
        data: { taskId: FIELD_TASK, status: "COMPLETED", instanceStatus: "ACTIVE" },
      });
      assert.equal(h.upstream.processTaskCalls.length, 1);
      const call = h.upstream.processTaskCalls[0];
      assert.equal(call?.method, "PUT");
      assert.equal(call?.path, `/api/v1/people/internal/self-tasks/${FIELD_TASK}/custom-field`);
      assert.deepEqual(call?.body, { employeeId: EMPLOYEE, value });
      assert.deepEqual(call?.query, {});
      assert.equal(call?.apiKey, TEST_TIME_WRITE_KEY);
      assert.notEqual(call?.apiKey, TEST_SERVICE_KEY);
      assert.equal(call?.tenantId, TENANT);
      assert.equal(call?.serviceName, "self-service");
      assert.equal(call?.authorization, undefined);
    }
  });
  assert.equal(logs.includes(SECRET_VALUE), false, "el log contiene el valor");
});

test("PUT custom-field: taskId en mayúsculas → se normaliza a minúsculas hacia people", async () => {
  const res = await fill({ value: "x" }, FIELD_TASK.toUpperCase());
  assert.equal(res.statusCode, 200);
  assert.equal(
    h.upstream.processTaskCalls[0]?.path,
    `/api/v1/people/internal/self-tasks/${FIELD_TASK}/custom-field`,
  );
});

test("PUT custom-field: null, ausente, tipo inválido, employeeId, campo extra, query o taskId no UUID → 422 sin llamar a people", async () => {
  const cases: { readonly path?: string; readonly payload: unknown }[] = [
    { payload: { value: null } },
    { payload: {} },
    { payload: { value: { nested: SECRET_VALUE } } },
    { payload: { value: [SECRET_VALUE, 3] } },
    { payload: { value: [null] } },
    { payload: { value: [""] } },
    { payload: { value: ["x".repeat(65)] } },
    { payload: { value: Array.from({ length: 51 }, (_, i) => `v${String(i)}`) } },
    { payload: { value: `${SECRET_VALUE}${"x".repeat(2000)}` } },
    { payload: { value: `${SECRET_VALUE}\u0000` } },
    { payload: { value: "ok", employeeId: OTHER_EMPLOYEE } },
    { payload: { value: "ok", note: "x" } },
    { path: `/me/tasks/no-es-uuid/custom-field`, payload: { value: "ok" } },
    {
      path: `/me/tasks/${FIELD_TASK}/custom-field?employeeId=${OTHER_EMPLOYEE}`,
      payload: { value: "ok" },
    },
  ];
  const logs = await captureLogs(async () => {
    for (const { path, payload } of cases) {
      const res = await inject(
        "PUT",
        path ?? `/me/tasks/${FIELD_TASK}/custom-field`,
        fillToken,
        payload,
      );
      assert.equal(res.statusCode, 422, JSON.stringify({ path, payload }).slice(0, 200));
      assert.equal(res.json().code, "SSVCOM0001");
      assert.equal(JSON.stringify(res.json()).includes(SECRET_VALUE), false);
    }
  });
  assert.equal(h.upstream.processTaskCalls.length, 0);
  assert.equal(logs.includes(SECRET_VALUE), false, "el log contiene el valor");
});

test("PUT custom-field: sin token → 401; sin self_service:read → 403; sin ficha → 404", async () => {
  assert.equal((await fill({ value: "x" }, FIELD_TASK, null)).statusCode, 401);
  const noRead = await fill({ value: "x" }, FIELD_TASK, TOKEN_NO_READ);
  assert.equal(noRead.statusCode, 403);
  assert.equal(noRead.json().code, "SSVCOM0003");
  assert.equal((await fill({ value: "x" }, FIELD_TASK, TOKEN_MANAGER)).statusCode, 403);
  const unlinked = await fill({ value: "x" }, FIELD_TASK, TOKEN_UNLINKED);
  assert.equal(unlinked.statusCode, 404);
  assert.equal(unlinked.json().code, "SSVSLF0001");
  assert.equal(h.upstream.processTaskCalls.length, 0);
});

test("PUT custom-field: rechazos de people propagados con su código, mensaje del BFF y un solo intento", async () => {
  const cases: readonly {
    readonly upstream: { status: number; code: string };
    readonly status: number;
    readonly code: string;
    readonly message?: string;
  }[] = [
    {
      upstream: { status: 404, code: "PPLPRC0002" },
      status: 404,
      code: "PPLPRC0002",
      message: "La tarea no existe o no está asignada a usted.",
    },
    {
      upstream: { status: 409, code: "PPLPRC0012" },
      status: 409,
      code: "PPLPRC0012",
      message: "El campo de esta tarea ya no puede rellenarse desde el portal.",
    },
    {
      upstream: { status: 422, code: "PPLPRC0013" },
      status: 422,
      code: "PPLPRC0013",
      message: "Debe indicar un valor para el campo.",
    },
    {
      upstream: { status: 422, code: "PPLCFD0007" },
      status: 422,
      code: "PPLCFD0007",
      message: "El valor no es válido para el campo de la tarea.",
    },
    { upstream: { status: 409, code: "PPLPRC0008" }, status: 409, code: "PPLPRC0008" },
    { upstream: { status: 422, code: "PPLCOM0001" }, status: 422, code: "SSVCOM0001" },
  ];
  const logs = await captureLogs(async () => {
    for (const { upstream, status, code, message } of cases) {
      h.upstream.processTaskCalls.length = 0;
      h.upstream.processTasks.fillField = peopleError(upstream.status, upstream.code, [
        { field: "value", issue: SECRET_VALUE },
      ]);
      const res = await fill({ value: SECRET_VALUE });
      assert.equal(res.statusCode, status, upstream.code);
      const body = res.json();
      assert.equal(body.code, code);
      if (message !== undefined) {
        assert.equal(body.message, message);
      }
      assert.deepEqual(body.errors, []);
      assert.equal(JSON.stringify(body).includes(SECRET_VALUE), false);
      assert.equal(h.upstream.processTaskCalls.length, 1, "un solo intento");
    }
  });
  assert.equal(logs.includes(SECRET_VALUE), false, "el log contiene el valor");
});

test("PUT custom-field: 429/500/502/503/504, clave rechazada, ruta inexistente o contrato roto → 503 y UN solo intento", async () => {
  const cases = [
    peopleError(429, "PPLCOM0007"),
    peopleError(500, "PPLCOM0004"),
    peopleError(502, "PPLCOM0004"),
    peopleError(503, "PPLCOM0004"),
    peopleError(504, "PPLCOM0004"),
    peopleError(401, "PPLSVC0001"),
    peopleError(403, "PPLCOM0003"),
    peopleError(404, "PPLCOM0006"),
    okData({ taskId: randomUUID(), status: "COMPLETED", instanceStatus: "ACTIVE" }),
    okData({ taskId: FIELD_TASK, status: "LINK_FAILED", instanceStatus: "ACTIVE" }),
  ];
  for (const response of cases) {
    h.upstream.processTaskCalls.length = 0;
    h.upstream.processTasks.fillField = response;
    const res = await fill({ value: "x" });
    assert.equal(res.statusCode, 503, JSON.stringify(response.body));
    assert.equal(res.json().code, "SSVSLF0002");
    assert.equal(h.upstream.processTaskCalls.length, 1, "sin reintento");
  }
});

test("PUT custom-field: 30/min por usuario; el 31.º → 429 sin llamar a people y no frena a otro usuario", async () => {
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await fill({ value: "x" }, FIELD_TASK, TOKEN_LIMIT)).statusCode, 200, String(i));
  }
  h.upstream.processTaskCalls.length = 0;
  const limited = await fill({ value: "x" }, FIELD_TASK, TOKEN_LIMIT);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "SSVCOM0007");
  assert.ok(limited.headers["retry-after"] !== undefined);
  assert.equal(h.upstream.processTaskCalls.length, 0);
  // Otras rutas del mismo usuario no consumen este cupo, ni el cupo es de otro usuario.
  assert.equal((await complete({}, TASK, TOKEN_LIMIT)).statusCode, 200);
  assert.equal((await fill({ value: "x" })).statusCode, 200);
});

test("GET /me/tasks 8.5B (B-5): taskKind AUSENTE (people anterior a 8.5B) → MANUAL; fuera del enum → 503", async () => {
  const { taskKind: _legacyKind, ...legacyTask } = TASK_JSON;
  void _legacyKind;
  h.upstream.processTasks.selfTasks = typedInstance([legacyTask]);
  const legacy = await inject("GET", "/me/tasks");
  assert.equal(legacy.statusCode, 200);
  assert.deepEqual(legacy.json().data.instances[0].tasks, [TASK_VIEW]);

  for (const task of [
    { ...TASK_JSON, taskKind: "UPLOAD" },
    { ...TASK_JSON, taskKind: null },
    // Sin taskKind cuenta como MANUAL: un customField o un linked siguen siendo contrato roto.
    { ...legacyTask, linked: true },
    { ...legacyTask, customField: CUSTOM_FIELD_JSON },
  ]) {
    h.upstream.processTasks.selfTasks = typedInstance([task]);
    const res = await inject("GET", "/me/tasks");
    assert.equal(res.statusCode, 503, JSON.stringify(task));
    assert.equal(res.json().code, "SSVSLF0002");
  }
});
