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

const TASK_JSON = {
  taskId: TASK,
  title: SECRET_TITLE,
  description: SECRET_DESCRIPTION,
  dueOn: "2026-12-28",
  status: "OPEN",
  slotTypes: ["EMPLOYEE", "POOL"],
  completionRule: "ANY",
  overdue: false,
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
  method: "GET" | "POST",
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
  };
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
    data: { instances: [INSTANCE_JSON] },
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
