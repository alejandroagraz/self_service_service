/**
 * CONTRATO — deriva del documento OpenAPI (DEC-16 = A, GAP-026 §7; Lote 6.1A, modo ESTRICTO, R4 + R8).
 * Sin allowlist: lo esperado se deriva de las rutas registradas (inventario `onRoute` del MISMO
 * ensamblado que producción, `createHttpApp`) menos una exclusión fija y cerrada. Impide que el
 * documento mienta:
 *
 *  0. `OPENAPI_DRIFT` ausente o `"strict"` ⇒ estricto; cualquier otro valor ⇒ el test FALLA (nadie
 *     puede relajarlo).
 *  1. Toda ruta registrada (sin las HEAD automáticas ni la exclusión fija) declara `schema` completo:
 *     `operationId` único en camelCase, `tags`, `summary`, `x-permission`, exactamente una respuesta
 *     2xx, `params` exactamente igual a los `:param` de la URL, `body` en POST/PUT/PATCH (salvo
 *     `BODYLESS_ACTIONS`) y en ningún otro método, y la completitud estructural de R8.2: `security`
 *     coherente con `x-permission`, 401 si no es `public`, 403 en TODA ruta con sesión (R8.8:
 *     `authenticate` traslada el 403 de identity como `FORBIDDEN`), 422 si hay
 *     `params`/`querystring`/`body` (salvo `UNVALIDATED_INPUTS`, R8.9).
 *  2. `x-permission` = la guarda REAL de la ruta, detectada por IDENTIDAD en sus hooks (R8.3,
 *     `onRequest` incluidos): la clave de `requirePermission` (marca en un `WeakMap` NO exportado que
 *     solo escribe esa fábrica), `authenticated` (la función `authenticate`), `public` ⇒ sin guarda y en
 *     `PUBLIC_ROUTES`. Dos claves ⇒ «varias guardas». `internal` NO existe en self_service (BFF
 *     llamante, sin preHandler de confianza entrante): ninguna ruta puede declararlo. `x-internal` solo
 *     con el propio documento.
 *  3. El documento publicado = rutas documentadas no `x-internal` (ni más ni menos), 0 `x-internal`,
 *     0 `$ref`, 0 componentes (`ALLOWED_COMPONENTS = []`), `info.title` constante, sin `servers`, sin
 *     `securitySchemes`/`tags` huérfanos.
 *  4. Regresiones en el ÚNICO scope de prefijo (`/api/v1/self-service`): (a) cuerpo/query inválido ⇒
 *     422 `SSVCOM0001`, nunca 400 de ajv; (b) en una ruta cuyo `response` tiene
 *     `additionalProperties: false`, un campo NO declarado sale íntegro; (c) un 4xx del catálogo sale
 *     con su envelope íntegro (`deepEqual`) aunque la ruta declare `response` para ese status.
 *  5. Las respuestas reales de las rutas tienen la forma documentada (clock-status con `workedSeconds`,
 *     DEC-69; marcación; horas extra; bóveda; eNPS; y las seis rutas documentadas en el Lote 6.1A).
 *
 * Sin base de datos: aplicación HTTP REAL con los dobles por red del arnés; las rutas cuyo upstream
 * el arnés no simula usan dobles de caso de uso registrados en el contenedor antes de construirla.
 */
import "../support/test-env";
import "reflect-metadata";

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import type { RouteOptions } from "fastify";
import { container } from "tsyringe";

import { GetMyPunctualityUseCase } from "../../src/modules/self-portal/application/use-cases/get-my-punctuality.use-case";
import { GetMyTeamStatusUseCase } from "../../src/modules/self-portal/application/use-cases/get-my-team-status.use-case";
import { GreetCelebrationUseCase } from "../../src/modules/self-portal/application/use-cases/greet-celebration.use-case";
import { ListMyCelebrationsUseCase } from "../../src/modules/self-portal/application/use-cases/list-my-celebrations.use-case";
import { UngreetCelebrationUseCase } from "../../src/modules/self-portal/application/use-cases/ungreet-celebration.use-case";
import { ERRORS } from "../../src/shared/errors/error-catalog";
import { API_PREFIX, OPENAPI_DOCUMENT_ROUTE } from "../../src/shared/infrastructure/http/app";
import {
  authenticate,
  requiredPermissionOf,
  requirePermission,
} from "../../src/shared/infrastructure/http/middlewares/authentication.middleware";
import {
  ALLOWED_COMPONENTS,
  OPENAPI_DESCRIPTION,
  OPENAPI_TITLE,
  OPENAPI_VERSION,
  routeCatalogOf,
  routeInventory,
} from "../../src/shared/infrastructure/http/openapi/openapi";
import {
  AUTHENTICATED_PERMISSION,
  PUBLIC_PERMISSION,
  X_INTERNAL,
  X_PERMISSION,
} from "../../src/shared/infrastructure/http/openapi/route-schema";
import {
  activeShiftOk,
  API,
  assignmentJson,
  buildHarness,
  createdData,
  okData,
  pagedData,
  vet,
  workSessionJson,
  type Harness,
} from "../support/http-harness";
import {
  balanceJson,
  ownItemJson,
  teamItemJson,
  teamValidationJson,
} from "../support/overtime-fixtures";

type Json = Record<string, unknown>;

// ----- 0. Modo -----
const MODE = process.env.OPENAPI_DRIFT ?? "strict";

/** Exclusión FIJA y CERRADA (R3): rutas de infraestructura sin `schema`. Constante, sin fichero. */
const FIXED_EXCLUSION: readonly string[] = ["GET /health", "GET /metrics", "OPTIONS *"];

/** Lista CERRADA de rutas `public` (sin guarda) de self_service: solo el propio documento OpenAPI. */
const PUBLIC_ROUTES: readonly string[] = [`GET ${OPENAPI_DOCUMENT_ROUTE}`];

/**
 * Lista CERRADA de acciones POST/PUT/PATCH sin cuerpo (R8.2). Toda otra escritura de self_service lleva
 * cuerpo (la subida de evidencia, binario crudo `string`/`binary`). Lote 8.3B: `open` y `acknowledge`
 * de una entrega son acciones sobre el recurso de la ruta (el controller rechaza cualquier campo con 422).
 * Lote 8.4A: `open` y `step-up` de una firma, igual.
 */
const BODYLESS_ACTIONS: readonly string[] = [
  "POST /api/v1/self-service/me/deliveries/:deliveryId/open",
  "POST /api/v1/self-service/me/deliveries/:deliveryId/acknowledge",
  "POST /api/v1/self-service/me/signatures/:signerId/open",
  "POST /api/v1/self-service/me/signatures/:signerId/step-up",
];

/**
 * Lista CERRADA de rutas con entradas documentadas que su controller NO valida (R8.9, deuda Baja):
 * no se les exige 422. Vacía: todas validan (`validateDto` o a mano en el controller, con 422).
 */
const UNVALIDATED_INPUTS: readonly string[] = [];

let h: Harness;
const TOKEN = "token-contrato";
/** Principal SIN `team:read` (regresión 4c: 403 del catálogo con su detalle). */
const TOKEN_WITHOUT_TEAM = "token-contrato-sin-equipo";
const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const USER = randomUUID();
const SESSION = randomUUID();
const CELEBRANT = randomUUID();

/** Respuesta del doble de puntualidad, con un campo que el `response` NO declara (regresión 4b). */
const PUNCTUALITY_WITH_EXTRA = {
  employeeId: EMPLOYEE,
  month: "2026-12",
  totalDays: 6,
  onTimeDays: 5,
  lateDays: 1,
  earlyDepartureDays: 0,
  totalDelayMinutes: 12,
  punctualityRate: 83.33,
  graceMinutes: 5,
  workedMinutesToday: 240,
  campoNoDeclarado: { anidado: [1, 2, 3] },
};

const CELEBRATION = {
  employeeId: CELEBRANT,
  fullName: "Luis Gómez",
  departmentName: "NOC",
  type: "BIRTHDAY",
  month: 12,
  day: 12,
  date: "2026-12-12",
  years: null,
  greetingCount: 1,
  greetedByMe: true,
  greeters: ["Ana Pérez"],
};

const GREETING_STATE = {
  celebrantEmployeeId: CELEBRANT,
  date: "2026-12-12",
  greetingCount: 1,
  greetedByMe: true,
  greeters: ["Ana Pérez"],
};

const TEAM_STATUS = {
  managerEmployeeId: EMPLOYEE,
  date: "2026-12-09",
  teamSize: 3,
  notCheckedIn: [{ employeeId: randomUUID(), fullName: "Carla Ruiz" }],
  absentToday: [
    {
      employeeId: randomUUID(),
      fullName: "Pedro Díaz",
      category: "VACATION",
      startDate: "2026-12-08",
      endDate: "2026-12-10",
      returnDate: "2026-12-11",
    },
  ],
};

before(async () => {
  // Dobles de caso de uso de las rutas cuyo upstream (canal interno de people/time) no simula el arnés.
  // El controller es `@singleton()` y los captura al construirse en `createHttpApp`.
  container.registerInstance(GetMyPunctualityUseCase, {
    execute: async () => PUNCTUALITY_WITH_EXTRA,
  } as unknown as GetMyPunctualityUseCase);
  container.registerInstance(GetMyTeamStatusUseCase, {
    execute: async () => TEAM_STATUS,
  } as unknown as GetMyTeamStatusUseCase);
  container.registerInstance(ListMyCelebrationsUseCase, {
    execute: async () => [CELEBRATION],
  } as unknown as ListMyCelebrationsUseCase);
  container.registerInstance(GreetCelebrationUseCase, {
    execute: async () => GREETING_STATE,
  } as unknown as GreetCelebrationUseCase);
  container.registerInstance(UngreetCelebrationUseCase, {
    execute: async () => ({
      ...GREETING_STATE,
      greetingCount: 0,
      greetedByMe: false,
      greeters: [],
    }),
  } as unknown as UngreetCelebrationUseCase);

  h = await buildHarness();
  h.upstream.principals.set(TOKEN, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read", "self_service:punch", "team:read"],
  });
  h.upstream.principals.set(TOKEN_WITHOUT_TEAM, {
    userId: USER,
    tenantId: TENANT,
    permissions: ["self_service:read"],
  });
  h.upstream.employees.set(TOKEN, { employeeId: EMPLOYEE, userId: USER, fullName: "Ana Pérez" });
  h.upstream.payslips.set(EMPLOYEE, [
    {
      id: randomUUID(),
      payrollRunId: randomUUID(),
      periodLabel: "Noviembre 2026",
      paymentDate: "2026-11-30",
      grossAmountBs: "1.000,00",
      deductionsBs: "100,00",
      netAmountBs: "900,00",
      referenceAmountUsd: "20,00",
      bcvRateApplied: "45,00",
      documentId: randomUUID(),
    },
  ]);
  const noc = assignmentJson("2026-11-22", "19:00", "07:00", "Guardia NOC Nocturna 12h", {
    isNightShift: true,
  });
  h.upstream.activeShift = activeShiftOk("Guardia NOC Nocturna 12h", [noc]);
  const session = workSessionJson({
    sessionId: SESSION,
    workDate: "2026-11-22",
    shiftAssignmentId: randomUUID(),
    scheduledStartAt: noc.startAt,
    scheduledEndAt: noc.endAt,
    clockInAt: vet("2026-11-22T18:30").toISOString(),
    overrun: {
      sessionId: SESSION,
      cycle: 1,
      noticesSent: 1,
      nextNoticeAt: vet("2026-11-23T07:30").toISOString(),
      abandonAt: vet("2026-11-23T08:20").toISOString(),
      awaitingAnswer: true,
    },
  });
  h.upstream.currentSession = okData(session);
  h.upstream.punches = okData(session);
  h.upstream.overrunAnswer = okData({
    sessionId: SESSION,
    status: "ACTIVE",
    overtimeRequestId: randomUUID(),
    answeredAt: vet("2026-11-23T07:31").toISOString(),
  });
});

after(async () => {
  await h.close();
});

const methodOf = (route: RouteOptions): string =>
  Array.isArray(route.method) ? route.method.join(",") : String(route.method);

const keyOf = (route: RouteOptions): string => `${methodOf(route)} ${route.url}`;

/** Rutas registradas sin las HEAD que Fastify duplica de cada GET. */
const registered = (): RouteOptions[] =>
  routeInventory(h.app).filter((route) => methodOf(route) !== "HEAD");

/** Rutas que DEBEN llevar `schema`: todas las registradas menos la exclusión fija. */
const required = (): RouteOptions[] =>
  registered().filter((route) => !FIXED_EXCLUSION.includes(keyOf(route)));

const schemaOf = (route: RouteOptions): Json => (route.schema ?? {}) as Json;

const routeByKey = (key: string): RouteOptions => {
  const route = registered().find((r) => keyOf(r) === key);
  assert.ok(route !== undefined, `ruta no registrada: ${key}`);
  return route;
};

const hooksOf = (route: Partial<RouteOptions>): unknown[] =>
  (["onRequest", "preParsing", "preValidation", "preHandler"] as const).flatMap((phase) => {
    const value: unknown = route[phase];
    if (value === undefined) {
      return [];
    }
    return Array.isArray(value) ? (value as unknown[]) : [value];
  });

/** Guarda REAL de la ruta según sus hooks (por identidad), en el vocabulario de `x-permission`. */
const realAccess = (route: Partial<RouteOptions>): string => {
  const hooks = hooksOf(route);
  const guards = hooks.map(requiredPermissionOf).filter((key): key is string => key !== undefined);
  if (guards.length > 1) {
    return `varias guardas (${guards.join(", ")})`;
  }
  if (guards.length === 1) {
    return guards[0] as string;
  }
  return hooks.includes(authenticate) ? AUTHENTICATED_PERMISSION : PUBLIC_PERMISSION;
};

/** `/me/payslips/:payslipId/content` → `/me/payslips/{payslipId}/content` (como @fastify/swagger). */
const openapiPath = (url: string): string => url.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

const publishedOperations = (document: Json): string[] =>
  Object.entries((document.paths ?? {}) as Record<string, Json>)
    .flatMap(([path, item]) => Object.keys(item).map((method) => `${method} ${path}`))
    .sort();

const findRefs = (node: unknown, found: string[] = []): string[] => {
  if (Array.isArray(node)) {
    node.forEach((item) => findRefs(item, found));
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node as Json)) {
      if (key === "$ref") {
        found.push(String(value));
      } else {
        findRefs(value, found);
      }
    }
  }
  return found;
};

const fetchPublished = async (): Promise<Json> => {
  const response = await h.app.inject({ method: "GET", url: OPENAPI_DOCUMENT_ROUTE });
  assert.equal(response.statusCode, 200);
  return response.json<Json>();
};

test("0. modo: OPENAPI_DRIFT ausente o 'strict'; cualquier otro valor falla", () => {
  assert.equal(MODE, "strict", `OPENAPI_DRIFT=${MODE}: el test de deriva solo admite 'strict'`);
});

test("exclusión fija: son exactamente las rutas registradas sin schema", () => {
  const keys = registered().map(keyOf);
  for (const entry of FIXED_EXCLUSION) {
    assert.ok(keys.includes(entry), `la exclusión fija cita una ruta no registrada: ${entry}`);
  }
  const withoutSchema = registered()
    .filter((route) => typeof schemaOf(route).operationId !== "string")
    .map(keyOf)
    .sort();
  assert.deepEqual(withoutSchema, [...FIXED_EXCLUSION].sort());
});

test("1. toda ruta exigida declara schema completo y estructuralmente coherente (R3, R8.2, R8.8, R8.9)", () => {
  const routes = required();
  assert.ok(routes.length > 0);
  const keys = routes.map(keyOf);
  for (const entry of [...BODYLESS_ACTIONS, ...UNVALIDATED_INPUTS]) {
    assert.ok(keys.includes(entry), `lista cerrada con una ruta no registrada: ${entry}`);
  }
  for (const route of routes) {
    const schema = schemaOf(route);
    const where = keyOf(route);
    const method = methodOf(route);
    assert.match(String(schema.operationId), /^[a-z][A-Za-z0-9]*$/, `${where}: operationId`);
    assert.ok(Array.isArray(schema.tags) && schema.tags.length > 0, `${where}: faltan tags`);
    assert.equal(typeof schema.summary, "string", `${where}: falta summary`);
    const xPermission = schema[X_PERMISSION];
    assert.equal(typeof xPermission, "string", `${where}: falta x-permission`);

    const response = schema.response as Record<string, Json> | undefined;
    assert.ok(response !== undefined, `${where}: falta response`);
    const statuses = Object.keys(response);
    const success = statuses.filter((status) => /^2\d\d$/.test(status));
    assert.equal(success.length, 1, `${where}: debe declarar exactamente una respuesta 2xx`);
    for (const [status, body] of Object.entries(response)) {
      assert.equal(typeof body.description, "string", `${where} ${status}: sin description`);
    }

    const pathParams = [...String(route.url).matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    const params = schema.params as Json | undefined;
    const declared = Object.keys((params?.properties as Json | undefined) ?? {});
    assert.deepEqual(declared.sort(), [...pathParams].sort(), `${where}: params ≠ :params`);

    if (["POST", "PUT", "PATCH"].includes(method)) {
      assert.equal(
        schema.body !== undefined,
        !BODYLESS_ACTIONS.includes(where),
        `${where}: body obligatorio salvo BODYLESS_ACTIONS`,
      );
    } else {
      assert.equal(schema.body, undefined, `${where}: body en un ${method}`);
    }

    const access = xPermission as string;
    const isPublic = access === PUBLIC_PERMISSION;
    assert.deepEqual(
      schema.security,
      isPublic ? [] : [{ bearerAuth: [] }],
      `${where}: security incoherente con x-permission=${access}`,
    );
    assert.equal(statuses.includes("401"), !isPublic, `${where}: 401 sii no es public`);
    // R8.8: `authenticate` puede responder 403 por sí misma (identity-client traslada el 403 de
    // `sessions/verify` como FORBIDDEN), así que también las `authenticated` lo declaran.
    assert.equal(statuses.includes("403"), !isPublic, `${where}: 403 sii no es public (R8.8)`);
    const hasInputs =
      schema.params !== undefined || schema.querystring !== undefined || schema.body !== undefined;
    if (hasInputs && !UNVALIDATED_INPUTS.includes(where)) {
      assert.ok(statuses.includes("422"), `${where}: 422 obligatorio con params/query/body`);
    }
    if (UNVALIDATED_INPUTS.includes(where)) {
      assert.ok(!statuses.includes("422"), `${where}: no valida sus entradas y declara 422`);
    }
  }
  const operationIds = routes.map((route) => schemaOf(route).operationId);
  assert.equal(new Set(operationIds).size, operationIds.length, "operationId repetido");
});

test("2. x-permission / x-internal coinciden con la guarda REAL (por identidad)", () => {
  for (const route of required()) {
    const schema = schemaOf(route);
    const where = keyOf(route);
    const xPermission = schema[X_PERMISSION] as string;
    assert.notEqual(xPermission, "internal", `${where}: self_service no tiene guarda de confianza`);
    assert.equal(
      realAccess(route),
      xPermission,
      `${where}: x-permission no coincide con sus hooks`,
    );
    if (xPermission === PUBLIC_PERMISSION) {
      assert.ok(PUBLIC_ROUTES.includes(where), `${where}: public fuera de PUBLIC_ROUTES`);
    }
    assert.equal(
      schema[X_INTERNAL] === true,
      where === `GET ${OPENAPI_DOCUMENT_ROUTE}`,
      `${where}: x-internal solo con el propio documento`,
    );
  }
  const keys = registered().map(keyOf);
  for (const entry of PUBLIC_ROUTES) {
    assert.ok(keys.includes(entry), `PUBLIC_ROUTES cita una ruta no registrada: ${entry}`);
  }
});

test("2b. el detector reconoce authenticated y marca dos claves de permiso como «varias guardas»", () => {
  assert.equal(realAccess({ preHandler: [authenticate] }), AUTHENTICATED_PERMISSION);
  assert.equal(realAccess({ onRequest: [authenticate] }), AUTHENTICATED_PERMISSION);
  assert.equal(realAccess({}), PUBLIC_PERMISSION);
  const permissionHooks = hooksOf(routeByKey(`GET ${API_PREFIX}/me/team-status`));
  assert.equal(realAccess({ preHandler: permissionHooks as never }), "team:read");
  assert.match(
    realAccess({
      preHandler: [...permissionHooks, requirePermission("self_service:read")] as never,
    }),
    /^varias guardas/,
  );
  // Una función con la misma forma que `authenticate` pero OTRA referencia no cuenta como guarda.
  const lookalike = async (): Promise<void> => undefined;
  assert.equal(realAccess({ preHandler: [lookalike] }), PUBLIC_PERMISSION);
});

test("3. documento publicado = rutas documentadas no x-internal; sin $ref, componentes ni huérfanos", async () => {
  const published = await fetchPublished();
  assert.equal(published.openapi, "3.0.3");
  assert.deepEqual(published.info, {
    title: OPENAPI_TITLE,
    description: OPENAPI_DESCRIPTION,
    version: OPENAPI_VERSION,
  });
  assert.equal(published.servers, undefined);

  const expected = required()
    .filter((route) => schemaOf(route)[X_INTERNAL] !== true)
    .map((route) => `${methodOf(route).toLowerCase()} ${openapiPath(String(route.url))}`)
    .sort();
  assert.deepEqual(publishedOperations(published), expected);

  const paths = published.paths as Record<string, Record<string, Json>>;
  for (const route of required()) {
    const schema = schemaOf(route);
    const inPublished = paths[openapiPath(String(route.url))]?.[methodOf(route).toLowerCase()];
    if (schema[X_INTERNAL] === true) {
      assert.equal(inPublished, undefined, `${keyOf(route)} es interna y se publicó`);
      continue;
    }
    assert.ok(inPublished !== undefined, `${keyOf(route)} no se publicó`);
    assert.equal(inPublished.operationId, schema.operationId);
    assert.equal(inPublished[X_PERMISSION], schema[X_PERMISSION]);
    assert.notEqual(inPublished[X_INTERNAL], true, `${keyOf(route)} es x-internal`);
  }

  assert.deepEqual(findRefs(published), [], "el documento publicado tiene $ref");
  assert.deepEqual(ALLOWED_COMPONENTS, []);
  const components = (published.components ?? {}) as Json;
  assert.equal(components.schemas, undefined, "ALLOWED_COMPONENTS = []");
  assert.deepEqual(Object.keys((components.securitySchemes ?? {}) as Json), ["bearerAuth"]);
  assert.equal(published.tags, undefined);

  // El 409 de la marcación documenta los dos códigos reales del catálogo.
  const punch = paths[`${API}/me/clock-punch`]?.post as Json;
  const conflict = (punch.responses as Json)["409"] as Json;
  const codes = (
    (((conflict.content as Json)["application/json"] as Json).schema as Json).properties as Json
  ).code as Json;
  assert.deepEqual(codes.enum, ["SSVCLK0002", "SSVCLK0003"]);
});

/** El miembro objeto de un `anyOf: [objeto, { type: "null" }]` (campo anidado y nullable). */
const objectSchemaOf = (schema: Json): Json => {
  const members = schema.anyOf;
  if (!Array.isArray(members)) {
    return schema;
  }
  const objectMember = (members as Json[]).find((member) => member.type === "object");
  assert.ok(objectMember !== undefined, "anyOf sin miembro objeto");
  return objectMember;
};

/** Las claves de `value` coinciden con las propiedades del esquema; recursivo en objetos no nulos. */
const assertShape = (value: unknown, rawSchema: Json, where: string): void => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return;
  }
  const schema = objectSchemaOf(rawSchema);
  const properties = (schema.properties ?? {}) as Record<string, Json>;
  const required = (schema.required ?? []) as string[];
  const keys = Object.keys(value);
  assert.deepEqual(
    [...keys].sort(),
    Object.keys(properties).sort(),
    `${where}: la respuesta real y el esquema documentado divergen`,
  );
  for (const name of required) {
    assert.ok(keys.includes(name), `${where}.${name}: requerido y ausente`);
  }
  for (const [name, child] of Object.entries(value as Json)) {
    assertShape(child, properties[name], `${where}.${name}`);
  }
};

/** Esquema de éxito documentado (200 por defecto) de una ruta del catálogo. */
const okSchemaOf = (method: string, url: string, status = "200"): Json => {
  const route = routeCatalogOf(h.app).find((r) => r.method === method && r.url === url);
  return (route?.schema?.response as Record<string, Json>)[status];
};

test("las respuestas reales de clock-punch y del aviso de fin de turno tienen la forma documentada", async () => {
  h.clock.set(vet("2026-11-23T07:31"));
  const punch = await h.app.inject({
    method: "POST",
    url: `${API}/me/clock-punch`,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    payload: { action: "BREAK" },
  });
  assert.equal(punch.statusCode, 200);
  assertShape(punch.json(), okSchemaOf("POST", `${API}/me/clock-punch`), "clock-punch");

  const answer = await h.app.inject({
    method: "POST",
    url: `${API}/me/shift-overruns/${SESSION}/answer`,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    payload: { answer: "CONTINUE" },
  });
  assert.equal(answer.statusCode, 200);
  assertShape(
    answer.json(),
    okSchemaOf("POST", `${API}/me/shift-overruns/:sessionId/answer`),
    "shift-overrun-answer",
  );
});

test("el documento declara la cabecera Idempotency-Key de clock-punch y los 404/409 del aviso", async () => {
  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const punch = document.paths[`${API}/me/clock-punch`]?.post as Json;
  const parameters = (punch.parameters ?? []) as Json[];
  assert.ok(
    parameters.some(
      (p) => p.in === "header" && p.name === "idempotency-key" && p.required !== true,
    ),
    "falta la cabecera opcional idempotency-key",
  );
  const answer = document.paths[`${API}/me/shift-overruns/{sessionId}/answer`]?.post as Json;
  const codesOf = (status: string): unknown =>
    (
      ((((answer.responses as Json)[status] as Json).content as Json)["application/json"] as Json)
        .schema as Json
    ).properties;
  assert.deepEqual(((codesOf("404") as Json).code as Json).enum, ["SSVSLF0001", "SSVSHF0001"]);
  assert.deepEqual(((codesOf("409") as Json).code as Json).enum, ["SSVSHF0002"]);
});

test("la respuesta real de clock-status tiene exactamente la forma documentada", async () => {
  h.uow.seedPunch(TENANT, EMPLOYEE, "CHECK_IN", vet("2026-11-22T18:30"));
  h.clock.set(vet("2026-11-23T02:00"));
  const res = await h.app.inject({
    method: "GET",
    url: `${API}/me/clock-status`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.statusCode, 200);
  const route = routeCatalogOf(h.app).find(
    (r) => r.method === "GET" && r.url === `${API}/me/clock-status`,
  );
  const okSchema = (route?.schema?.response as Record<string, Json>)["200"];
  assertShape(res.json(), okSchema, "clock-status");
});

test("las respuestas reales de las rutas de horas extra excepcionales tienen la forma documentada", async () => {
  const requestId = randomUUID();
  h.upstream.overtime.submit = createdData({
    id: requestId,
    status: "PENDING_SUPERVISOR_VALIDATION",
    requestedMinutes: 120,
    exceededLimits: ["DAILY"],
    supervisorValidation: null,
  });
  h.upstream.overtime.ownRequests = pagedData([
    ownItemJson(),
    ownItemJson({
      status: "APPROVED",
      approvedMinutes: 120,
      approvedBreakdown: [{ category: "NOCTURNA_80", minutes: 120 }],
    }),
  ]);
  h.upstream.overtime.balance = okData(
    balanceJson({ monthly: balanceJson().daily as Record<string, unknown> }),
  );
  h.upstream.overtime.teamList = pagedData([
    teamItemJson({ supervisorValidation: teamValidationJson() }),
  ]);
  h.upstream.overtime.validation = (id) =>
    okData({ id, status: "PENDING_HR_APPROVAL", supervisorValidation: teamValidationJson() });

  const auth = { authorization: `Bearer ${TOKEN}` };
  const json = { ...auth, "content-type": "application/json" };
  const submit = await h.app.inject({
    method: "POST",
    url: `${API}/me/overtime-exceptions`,
    headers: json,
    payload: {
      startAt: "2026-11-22T18:00:00-04:00",
      endAt: "2026-11-22T20:00:00-04:00",
      justification: "Cierre del incidente fuera de turno.",
    },
  });
  assert.equal(submit.statusCode, 201);
  assertShape(
    submit.json(),
    okSchemaOf("POST", `${API}/me/overtime-exceptions`, "201"),
    "overtime-exceptions",
  );

  const cases: [string, string][] = [
    [`${API}/me/overtime-requests`, `${API}/me/overtime-requests`],
    [`${API}/me/overtime-balance`, `${API}/me/overtime-balance`],
    [`${API}/team/overtime-exceptions`, `${API}/team/overtime-exceptions`],
  ];
  for (const [url, route] of cases) {
    const res = await h.app.inject({ method: "GET", url, headers: auth });
    assert.equal(res.statusCode, 200, url);
    const body = res.json() as { data: unknown };
    assertShape(body, okSchemaOf("GET", route), route);
    if (Array.isArray(body.data)) {
      const listSchema = (okSchemaOf("GET", route).properties as Record<string, Json>).data;
      for (const item of body.data) {
        assertShape(item, listSchema.items as Json, `${route}[]`);
      }
    }
  }

  // approvedBreakdown (D10): lista nullable de { category, minutes } documentada y real coinciden.
  const own = await h.app.inject({
    method: "GET",
    url: `${API}/me/overtime-requests`,
    headers: auth,
  });
  const itemSchema = (
    (okSchemaOf("GET", `${API}/me/overtime-requests`).properties as Record<string, Json>).data
      .items as Json
  ).properties as Record<string, Json>;
  const breakdownSchema = itemSchema.approvedBreakdown;
  assert.ok(Array.isArray(breakdownSchema.anyOf), "approvedBreakdown debe documentarse nullable");
  const arraySchema = (breakdownSchema.anyOf as Json[]).find((member) => member.type === "array");
  assert.ok(arraySchema !== undefined, "approvedBreakdown debe documentarse como lista");
  const approvedItem = (own.json() as { data: Record<string, unknown>[] }).data[1];
  const breakdown = approvedItem.approvedBreakdown as Record<string, unknown>[];
  assert.equal(breakdown.length, 1);
  assertShape(breakdown[0], arraySchema.items as Json, "approvedBreakdown[]");
  assert.equal((own.json() as { data: Record<string, unknown>[] }).data[0].approvedBreakdown, null);

  const validation = await h.app.inject({
    method: "POST",
    url: `${API}/team/overtime-exceptions/${requestId}/validation`,
    headers: json,
    payload: { result: "CONFIRMED", comment: "Correcto." },
  });
  assert.equal(validation.statusCode, 200);
  assertShape(
    validation.json(),
    okSchemaOf("POST", `${API}/team/overtime-exceptions/:id/validation`),
    "overtime-validation",
  );
});

test("el documento declara el 201 del alta y los códigos SSVOVT de horas extra", async () => {
  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const codesOf = (operation: Json, status: string): unknown =>
    (
      (
        (
          (((operation.responses as Json)[status] as Json).content as Json)[
            "application/json"
          ] as Json
        ).schema as Json
      ).properties as Json
    ).code;
  const submit = document.paths[`${API}/me/overtime-exceptions`]?.post as Json;
  const responses = submit.responses as Json;
  assert.ok(responses["201"] !== undefined && responses["200"] === undefined, "alta = 201");
  assert.deepEqual((codesOf(submit, "409") as Json).enum, ["SSVOVT0006"]);
  assert.deepEqual((codesOf(submit, "422") as Json).enum, [
    "SSVCOM0001",
    "SSVOVT0001",
    "SSVOVT0008",
    "SSVOVT0011",
    "SSVOVT0007",
    "SSVOVT0013",
    "SSVOVT0014",
  ]);
  // MD-6A I-5: cabecera opcional de idempotencia del alta, como la de la marcación.
  assert.ok(
    ((submit.parameters ?? []) as Json[]).some(
      (p) => p.in === "header" && p.name === "idempotency-key" && p.required !== true,
    ),
    "falta la cabecera opcional idempotency-key del alta",
  );
  const validation = document.paths[`${API}/team/overtime-exceptions/{id}/validation`]
    ?.post as Json;
  assert.deepEqual((codesOf(validation, "403") as Json).enum, ["SSVCOM0003", "SSVOVT0010"]);
  assert.deepEqual((codesOf(validation, "409") as Json).enum, ["SSVOVT0009"]);
});

test("Lote 4.5A: las respuestas reales de la bóveda, la política y la subida de evidencia tienen la forma documentada", async () => {
  const documentId = randomUUID();
  h.upstream.documentsApi.employeeDocuments = pagedData([
    {
      id: documentId,
      kind: "CONTRACT",
      originalFilename: null,
      contentType: "application/pdf",
      sizeBytes: 10,
      createdAt: "2026-11-20T15:00:00.000Z",
      sourceService: "manual",
    },
  ]);
  h.upstream.documentsApi.uploadPolicy = okData({
    maxSizeMb: 10,
    technicalMaxSizeMb: 25,
    allowedTypes: [{ type: "pdf", mime: "application/pdf", extensions: [".pdf"] }],
  });
  h.upstream.documentsApi.evidence = createdData({
    documentId,
    sizeBytes: 9,
    detectedType: "pdf",
  });
  const auth = { authorization: `Bearer ${TOKEN}` };

  const list = await h.app.inject({ method: "GET", url: `${API}/me/documents`, headers: auth });
  assert.equal(list.statusCode, 200);
  assertShape(list.json(), okSchemaOf("GET", `${API}/me/documents`), "me/documents");
  const listSchema = (okSchemaOf("GET", `${API}/me/documents`).properties as Record<string, Json>)
    .data;
  assertShape(list.json().data[0], listSchema.items as Json, "me/documents[]");

  const policy = await h.app.inject({
    method: "GET",
    url: `${API}/me/documents/upload-policy`,
    headers: auth,
  });
  assert.equal(policy.statusCode, 200);
  assertShape(policy.json(), okSchemaOf("GET", `${API}/me/documents/upload-policy`), "policy");

  const evidence = await h.app.inject({
    method: "POST",
    url: `${API}/me/evidence`,
    headers: { ...auth, "content-type": "application/pdf", "x-file-name": "e.pdf" },
    payload: Buffer.from("%PDF-1.7"),
  });
  assert.equal(evidence.statusCode, 201);
  assertShape(evidence.json(), okSchemaOf("POST", `${API}/me/evidence`, "201"), "evidence");

  // El documento publicado declara el cuerpo binario crudo de la subida.
  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const upload = document.paths[`${API}/me/evidence`]?.post as Json;
  const content = (upload.requestBody as Json).content as Record<string, Json>;
  assert.deepEqual(Object.keys(content).sort(), [
    "application/pdf",
    "image/jpeg",
    "image/png",
    "image/webp",
  ]);
  assert.deepEqual(content["application/pdf"].schema, { type: "string", format: "binary" });
});

test("Lote 8.3B: las respuestas reales de los documentos recibidos tienen la forma documentada y los códigos SSVDOC", async () => {
  const deliveryId = randomUUID();
  h.upstream.documentsApi.deliveries = pagedData([
    {
      id: deliveryId,
      distributionId: randomUUID(),
      title: "Circular",
      message: null,
      requiresAcknowledgment: true,
      status: "DELIVERED",
      deliveredAt: "2026-12-16T09:00:00.000Z",
      readAt: null,
      acknowledgedAt: null,
      hasDocument: true,
    },
  ]);
  h.upstream.documentsApi.deliveryOpen = okData({
    id: deliveryId,
    status: "READ",
    readAt: "2026-12-17T10:00:00.000Z",
    acknowledgedAt: null,
  });
  h.upstream.documentsApi.deliveryAcknowledge = okData({
    id: deliveryId,
    status: "ACKNOWLEDGED",
    readAt: "2026-12-17T10:00:00.000Z",
    acknowledgedAt: "2026-12-17T10:01:00.000Z",
  });
  const auth = { authorization: `Bearer ${TOKEN}` };

  const list = await h.app.inject({ method: "GET", url: `${API}/me/deliveries`, headers: auth });
  assert.equal(list.statusCode, 200);
  assertShape(list.json(), okSchemaOf("GET", `${API}/me/deliveries`), "me/deliveries");
  const listSchema = (okSchemaOf("GET", `${API}/me/deliveries`).properties as Record<string, Json>)
    .data;
  assertShape(list.json().data[0], listSchema.items as Json, "me/deliveries[]");

  for (const action of ["open", "acknowledge"]) {
    const res = await h.app.inject({
      method: "POST",
      url: `${API}/me/deliveries/${deliveryId}/${action}`,
      headers: auth,
    });
    assert.equal(res.statusCode, 200, action);
    assertShape(
      res.json(),
      okSchemaOf("POST", `${API}/me/deliveries/:deliveryId/${action}`),
      `me/deliveries/${action}`,
    );
  }

  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const codesOf = (operation: Json, status: string): unknown =>
    (
      (
        (
          (((operation.responses as Json)[status] as Json).content as Json)[
            "application/json"
          ] as Json
        ).schema as Json
      ).properties as Json
    ).code;
  const content = document.paths[`${API}/me/deliveries/{deliveryId}/content`]?.get as Json;
  assert.deepEqual((codesOf(content, "404") as Json).enum, ["SSVSLF0001", "SSVDOC0002"]);
  assert.deepEqual((codesOf(content, "409") as Json).enum, ["SSVDOC0003"]);
  const acknowledge = document.paths[`${API}/me/deliveries/{deliveryId}/acknowledge`]?.post as Json;
  assert.deepEqual((codesOf(acknowledge, "409") as Json).enum, ["SSVDOC0004"]);
  assert.equal(acknowledge.requestBody, undefined, "acción sin cuerpo");
});

test("Lote 8.4A: las respuestas reales de la firma tienen la forma documentada y los códigos DOCSIG", async () => {
  const signerId = randomUUID();
  const signature = (overrides: Json = {}): Json => ({
    signer_id: signerId,
    request_id: randomUUID(),
    title: "Contrato",
    message: null,
    role: "SIGNER",
    status: "VIEWED",
    request_status: "IN_PROGRESS",
    routing: "PARALLEL",
    routing_order: 1,
    expires_at: "2027-01-02T10:00:00.000Z",
    viewed_at: "2026-12-18T10:00:00.000Z",
    acted_at: null,
    decline_reason_code: null,
    created_at: "2026-12-18T09:00:00.000Z",
    completed_at: null,
    ...overrides,
  });
  const acted = { acted_at: "2026-12-18T10:05:00.000Z" };
  h.upstream.documentsApi.signatures = okData({ items: [signature()], next_cursor: "YWJj" });
  h.upstream.documentsApi.signatureDetail = okData(signature());
  h.upstream.documentsApi.signatureOpen = okData(signature());
  h.upstream.documentsApi.signatureStepUp = createdData({
    challenge_id: randomUUID(),
    method: "TOTP",
    expires_at: "2026-12-18T10:10:00.000Z",
  });
  h.upstream.documentsApi.signatureSign = okData(signature({ status: "SIGNED", ...acted }));
  h.upstream.documentsApi.signatureApprove = okData(
    signature({ role: "APPROVER", status: "APPROVED", ...acted }),
  );
  h.upstream.documentsApi.signatureDecline = okData(
    signature({ status: "DECLINED", decline_reason_code: "OTHER", ...acted }),
  );
  const auth = { authorization: `Bearer ${TOKEN}` };
  const base = `${API}/me/signatures`;

  const list = await h.app.inject({ method: "GET", url: base, headers: auth });
  assert.equal(list.statusCode, 200);
  assertShape(list.json(), okSchemaOf("GET", base), "me/signatures");
  const detail = await h.app.inject({ method: "GET", url: `${base}/${signerId}`, headers: auth });
  assertShape(detail.json(), okSchemaOf("GET", `${base}/:signerId`), "me/signatures/:id");

  const bodies: Record<string, Json | undefined> = {
    open: undefined,
    "step-up": undefined,
    sign: { challenge_id: randomUUID(), code: "123456", typed_name: "Ana" },
    approve: { challenge_id: randomUUID(), code: "123456" },
    decline: { reason_code: "OTHER", comment: "x" },
  };
  for (const [action, payload] of Object.entries(bodies)) {
    const res = await h.app.inject({
      method: "POST",
      url: `${base}/${signerId}/${action}`,
      headers: {
        ...auth,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    assert.equal(res.statusCode, action === "step-up" ? 201 : 200, action);
    assertShape(
      res.json(),
      okSchemaOf("POST", `${base}/:signerId/${action}`, action === "step-up" ? "201" : "200"),
      action,
    );
  }

  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const codesOf = (operation: Json, status: string): unknown =>
    (
      (
        (
          (((operation.responses as Json)[status] as Json).content as Json)[
            "application/json"
          ] as Json
        ).schema as Json
      ).properties as Json
    ).code;
  const sign = document.paths[`${base}/{signerId}/sign`]?.post as Json;
  assert.deepEqual((codesOf(sign, "422") as Json).enum, ["SSVCOM0001", "DOCSIG0017"]);
  assert.deepEqual((codesOf(sign, "423") as Json).enum, ["DOCSIG0011", "DOCSIG0018"]);
  const content = document.paths[`${base}/{signerId}/content`]?.get as Json;
  assert.deepEqual((codesOf(content, "409") as Json).enum, ["DOCSIG0012"]);
  const stepUp = document.paths[`${base}/{signerId}/step-up`]?.post as Json;
  assert.equal(stepUp.requestBody, undefined, "acción sin cuerpo");
  assert.ok(((codesOf(stepUp, "429") as Json).enum as string[]).includes("DOCSIG0010"));
});

test("Lote 4.6B: las respuestas reales de las encuestas eNPS tienen la forma documentada y los códigos SSVENP", async () => {
  const campaignId = randomUUID();
  h.upstream.talent.pending = okData({
    campaigns: [
      { id: campaignId, title: "Clima Q4", startsOn: "2026-12-01", endsOn: "2026-12-15" },
    ],
  });
  h.upstream.talent.responses = createdData({});
  const auth = { authorization: `Bearer ${TOKEN}` };

  const pending = await h.app.inject({ method: "GET", url: `${API}/me/enps`, headers: auth });
  assert.equal(pending.statusCode, 200);
  assertShape(pending.json(), okSchemaOf("GET", `${API}/me/enps`), "me/enps");

  const submitted = await h.app.inject({
    method: "POST",
    url: `${API}/me/enps/${campaignId}`,
    headers: { ...auth, "content-type": "application/json" },
    payload: { score: 9, comment: "Bien" },
  });
  assert.equal(submitted.statusCode, 201);
  assertShape(
    submitted.json(),
    okSchemaOf("POST", `${API}/me/enps/:campaignId`, "201"),
    "me/enps/:campaignId",
  );

  const document = (
    await h.app.inject({ method: "GET", url: `${API}/docs/openapi.json` })
  ).json() as { paths: Record<string, Record<string, Json>> };
  const codesOf = (operation: Json, status: string): unknown =>
    (
      (
        (
          (((operation.responses as Json)[status] as Json).content as Json)[
            "application/json"
          ] as Json
        ).schema as Json
      ).properties as Json
    ).code;
  const submit = document.paths[`${API}/me/enps/{campaignId}`]?.post as Json;
  assert.deepEqual((codesOf(submit, "409") as Json).enum, ["SSVENP0001"]);
  assert.deepEqual((codesOf(submit, "404") as Json).enum, ["SSVSLF0001", "SSVENP0002"]);
  assert.deepEqual((codesOf(submit, "422") as Json).enum, ["SSVCOM0001", "SSVENP0003"]);
  assert.deepEqual((codesOf(submit, "503") as Json).enum, ["SSVCOM0013", "SSVSLF0002"]);
});

test("Lote 6.1A: las respuestas reales de las seis rutas documentadas tienen la forma documentada", async () => {
  const auth = { authorization: `Bearer ${TOKEN}` };
  const listCases: [string, string][] = [
    [`${API}/me/payslips`, `${API}/me/payslips`],
    [`${API}/me/celebrations?windowDays=30`, `${API}/me/celebrations`],
  ];
  for (const [url, route] of listCases) {
    const res = await h.app.inject({ method: "GET", url, headers: auth });
    assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
    const body = res.json() as { data: unknown[] };
    assertShape(body, okSchemaOf("GET", route), route);
    assert.ok(body.data.length > 0, `${route}: lista vacía, la forma no se comprueba`);
    const itemSchema = (okSchemaOf("GET", route).properties as Record<string, Json>).data
      .items as Json;
    for (const item of body.data) {
      assertShape(item, itemSchema, `${route}[]`);
    }
  }

  const objectCases: {
    method: "GET" | "POST" | "DELETE";
    url: string;
    route: string;
    payload?: Json;
  }[] = [
    { method: "GET", url: `${API}/me/team-status?date=2026-12-09`, route: `${API}/me/team-status` },
    {
      method: "POST",
      url: `${API}/me/celebrations/greet`,
      route: `${API}/me/celebrations/greet`,
      payload: { celebrantEmployeeId: CELEBRANT, type: "BIRTHDAY", date: "2026-12-12" },
    },
    {
      method: "DELETE",
      url: `${API}/me/celebrations/greet?celebrantEmployeeId=${CELEBRANT}&date=2026-12-12`,
      route: `${API}/me/celebrations/greet`,
    },
  ];
  for (const { method, url, route, payload } of objectCases) {
    const res = await h.app.inject({
      method,
      url,
      headers: payload === undefined ? auth : { ...auth, "content-type": "application/json" },
      payload,
    });
    assert.equal(res.statusCode, 200, `${method} ${url}: ${res.body}`);
    assertShape(res.json(), okSchemaOf(method, route), `${method} ${route}`);
  }
  const team = (
    await h.app.inject({ method: "GET", url: `${API}/me/team-status`, headers: auth })
  ).json() as { data: { notCheckedIn: unknown[]; absentToday: unknown[] } };
  const teamData = (okSchemaOf("GET", `${API}/me/team-status`).properties as Record<string, Json>)
    .data.properties as Record<string, Json>;
  assertShape(team.data.notCheckedIn[0], teamData.notCheckedIn.items as Json, "notCheckedIn[]");
  assertShape(team.data.absentToday[0], teamData.absentToday.items as Json, "absentToday[]");
});

test("Lote 8.1: la respuesta real de /me/custom-fields tiene la forma documentada", async () => {
  const route = `${API}/me/custom-fields`;
  h.upstream.selfCustomFields = {
    status: 200,
    body: {
      success: true,
      data: {
        items: [
          { key: "apodo", label: "Apodo", type: "TEXT", value: "Anita", displayValue: "Anita" },
          {
            key: "idiomas",
            label: "Idiomas",
            type: "MULTI_SELECT",
            value: ["es"],
            displayValue: "Español",
          },
        ],
      },
    },
  };
  const res = await h.app.inject({
    method: "GET",
    url: route,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { data: { items: unknown[] } };
  const schema = okSchemaOf("GET", route);
  assertShape(body, schema, route);
  const dataSchema = (schema.properties as Record<string, Json>).data;
  const itemSchema = ((dataSchema.properties as Record<string, Json>).items as Json).items as Json;
  assert.equal(body.data.items.length, 2);
  for (const item of body.data.items) {
    assertShape(item, itemSchema, `${route}.items[]`);
  }
  assert.deepEqual([...((itemSchema.required ?? []) as string[])].sort(), [
    "displayValue",
    "key",
    "label",
    "type",
    "value",
  ]);
  const valueSchema = (itemSchema.properties as Record<string, Json>).value;
  assert.deepEqual(
    (valueSchema.anyOf as Json[]).map((alternative) => alternative.type),
    ["string", "number", "boolean", "array", "null"],
  );
});

// ----- 4. Regresiones (único scope de prefijo: /api/v1/self-service) -----

test("4a. regresión: con el validador de Fastify desactivado, una entrada inválida da 422 SSVCOM0001 (no 400)", async () => {
  const cases: { method: "GET" | "POST" | "DELETE"; url: string; payload?: unknown }[] = [
    // Tipo que el JSON Schema declara como string-enum: ajv daría 400.
    { method: "POST", url: `${API}/me/clock-punch`, payload: { action: 42 } },
    // Lote 6.1A: cuerpo con tipos incorrectos y una propiedad no declarada (forbidNonWhitelisted).
    {
      method: "POST",
      url: `${API}/me/celebrations/greet`,
      payload: { celebrantEmployeeId: "x", type: 1, date: "ayer", extra: true },
    },
    // Query que el esquema declara integer (validada a mano en el controller).
    { method: "GET", url: `${API}/me/celebrations?windowDays=abc` },
    // Query fuera del patrón documentado.
    { method: "GET", url: `${API}/me/punctuality?month=2026-13` },
    { method: "GET", url: `${API}/me/team-status?date=2026-02-31` },
    // Query obligatoria ausente.
    { method: "DELETE", url: `${API}/me/celebrations/greet` },
    // Query validada con `validateDto`.
    { method: "GET", url: `${API}/me/absences?year=1999` },
  ];
  for (const { method, url, payload } of cases) {
    const res = await h.app.inject({
      method,
      url,
      headers:
        payload === undefined
          ? { authorization: `Bearer ${TOKEN}` }
          : { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      payload: payload as never,
    });
    assert.equal(res.statusCode, 422, `${method} ${url}: ${res.body}`);
    const body = res.json<Json>();
    assert.equal(body.code, ERRORS.VALIDATION_FAILED.code, `${method} ${url}`);
    assert.equal(body.success, false);
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0, `${method} ${url}: errors`);
  }
});

test("4b. regresión: un campo NO declarado en un response con additionalProperties:false sale íntegro", async () => {
  const route = routeByKey(`GET ${API_PREFIX}/me/punctuality`);
  const ok = (schemaOf(route).response as Record<string, Json>)["200"] as Json;
  assert.equal(ok.additionalProperties, false, "envelope cerrado");
  const data = (ok.properties as Record<string, Json>).data as Json;
  assert.equal(data.additionalProperties, false, "data cerrado");
  assert.equal(
    (data.properties as Json).campoNoDeclarado,
    undefined,
    "el campo de la prueba no debe estar documentado",
  );

  const res = await h.app.inject({
    method: "GET",
    url: `${API}/me/punctuality?month=2026-12`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json<Json>().data, PUNCTUALITY_WITH_EXTRA);
});

test("4c. regresión: un 4xx del catálogo sale con su envelope íntegro aunque la ruta lo declare", async () => {
  // 401 sin token en una ruta que declara 401.
  const punctuality = routeByKey(`GET ${API_PREFIX}/me/punctuality`);
  assert.ok(Object.keys(schemaOf(punctuality).response as Json).includes("401"));
  const unauthorized = await h.app.inject({ method: "GET", url: `${API}/me/punctuality` });
  assert.equal(unauthorized.statusCode, 401);
  assert.deepEqual(unauthorized.json<Json>(), {
    success: false,
    statusCode: 401,
    code: ERRORS.UNAUTHORIZED.code,
    message: ERRORS.UNAUTHORIZED.message,
    data: null,
    errors: [],
  });

  // 403 del permiso que falta, con su detalle, en una ruta que declara 403.
  const teamStatus = routeByKey(`GET ${API_PREFIX}/me/team-status`);
  assert.ok(Object.keys(schemaOf(teamStatus).response as Json).includes("403"));
  const forbidden = await h.app.inject({
    method: "GET",
    url: `${API}/me/team-status`,
    headers: { authorization: `Bearer ${TOKEN_WITHOUT_TEAM}` },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.deepEqual(forbidden.json<Json>(), {
    success: false,
    statusCode: 403,
    code: ERRORS.FORBIDDEN.code,
    message: ERRORS.FORBIDDEN.message,
    data: null,
    errors: [{ field: "permission", issue: "team:read" }],
  });

  // 422 de validación, con su detalle, en una ruta que declara 422.
  const invalid = await h.app.inject({
    method: "GET",
    url: `${API}/me/punctuality?month=13`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(invalid.statusCode, 422);
  assert.deepEqual(invalid.json<Json>(), {
    success: false,
    statusCode: 422,
    code: ERRORS.VALIDATION_FAILED.code,
    message: ERRORS.VALIDATION_FAILED.message,
    data: null,
    errors: [{ field: "month", issue: "Se requiere un `month` con formato AAAA-MM." }],
  });
});
