/**
 * BJ-328 (mini-lote de Bajas operativas, DEC-92, D-BJOP-6) — test parametrizado por cliente del BFF contra
 * un doble HTTP local: un 429 o un 500 del servicio de confianza NO se reintenta (MD-11, D-MD11-5) y sale
 * como 503 `SSVSLF0002`; un 502/503/504 en una LECTURA sí se reintenta (`MAX_TRANSIENT_ATTEMPTS`) antes
 * del 503. Cubre los clientes que no tenían test propio de este contrato (payroll, time, people-internal,
 * documents, overtime, work-session) y repite los ya cubiertos (people, absences, talent) para fijar el
 * contrato común en un solo sitio.
 */
import "../support/test-env";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AppError } from "../../src/shared/errors/app-error";
import { AbsencesClient } from "../../src/shared/infrastructure/http/absences-client";
import {
  DocumentsClient,
  type DocumentContentLimits,
} from "../../src/shared/infrastructure/http/documents-client";
import type { DocumentStreamAbortObserver } from "../../src/shared/infrastructure/http/idle-timeout-stream";
import { MAX_TRANSIENT_ATTEMPTS } from "../../src/shared/infrastructure/http/internal-http";
import { OvertimeClient } from "../../src/shared/infrastructure/http/overtime-client";
import { PayrollClient } from "../../src/shared/infrastructure/http/payroll-client";
import { PeopleClient } from "../../src/shared/infrastructure/http/people-client";
import { PeopleInternalClient } from "../../src/shared/infrastructure/http/people-internal-client";
import { TalentClient } from "../../src/shared/infrastructure/http/talent-client";
import { TimeClient } from "../../src/shared/infrastructure/http/time-client";
import { WorkSessionClient } from "../../src/shared/infrastructure/http/work-session-client";

const READ_KEY = "clave-lectura-bj328";
const WRITE_KEY = "clave-escritura-bj328";
/** Holgado: con toda la suite en paralelo, la primera conexión puede tardar más de 1 s. */
const TIMEOUT_MS = 2_000;
const TENANT = randomUUID();
const EMPLOYEE = randomUUID();
const ACTOR = randomUUID();

let server: Server;
let baseUrl: string;
let calls = 0;
let status = 503;

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls += 1;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, statusCode: status, code: "UPSTREAM", data: null }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls = 0;
});

/** Una lectura representativa por cliente (todas con reintento de transitorios). */
const CLIENTS: readonly { readonly name: string; readonly call: () => Promise<unknown> }[] = [
  {
    name: "people (perfil propio)",
    call: () => new PeopleClient(baseUrl, READ_KEY, TIMEOUT_MS).getMyProfile("token-usuario"),
  },
  {
    name: "people-internal (mis tareas)",
    call: () =>
      new PeopleInternalClient(baseUrl, READ_KEY, WRITE_KEY, TIMEOUT_MS).getSelfTasks(
        TENANT,
        EMPLOYEE,
      ),
  },
  {
    name: "payroll (recibos)",
    call: () => new PayrollClient(baseUrl, READ_KEY, TIMEOUT_MS).listPayslips(TENANT, EMPLOYEE),
  },
  {
    name: "time (turno activo)",
    call: () => new TimeClient(baseUrl, READ_KEY, TIMEOUT_MS).getActiveShift(TENANT, EMPLOYEE),
  },
  {
    name: "absences (saldo)",
    call: () => new AbsencesClient(baseUrl, READ_KEY, TIMEOUT_MS).getLeaveBalance(TENANT, EMPLOYEE),
  },
  {
    name: "overtime (solicitudes propias)",
    call: () =>
      new OvertimeClient(baseUrl, READ_KEY, WRITE_KEY, TIMEOUT_MS).listOwnRequests(
        { tenantId: TENANT, actingUserId: ACTOR },
        EMPLOYEE,
        {},
      ),
  },
  {
    name: "work-session (jornada en curso)",
    call: () =>
      new WorkSessionClient(baseUrl, READ_KEY, WRITE_KEY, TIMEOUT_MS).getCurrentWorkSession(
        { tenantId: TENANT, actingUserId: ACTOR },
        EMPLOYEE,
      ),
  },
  {
    name: "documents (mis documentos)",
    call: () =>
      new DocumentsClient(
        baseUrl,
        READ_KEY,
        WRITE_KEY,
        TIMEOUT_MS,
        TIMEOUT_MS,
        {} as DocumentContentLimits,
        {} as DocumentStreamAbortObserver,
      ).listEmployeeDocuments({ tenantId: TENANT, employeeId: EMPLOYEE }, {}),
  },
  {
    name: "talent (eNPS pendiente)",
    call: () =>
      new TalentClient(baseUrl, READ_KEY, WRITE_KEY, TIMEOUT_MS).listPending({
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      }),
  },
];

const assertUnavailable = async (call: () => Promise<unknown>, label: string): Promise<void> => {
  await assert.rejects(call, (error: unknown) => {
    assert.ok(error instanceof AppError, `${label}: AppError`);
    assert.equal(error.code, "SSVSLF0002", label);
    assert.equal(error.statusCode, 503, label);
    return true;
  });
};

for (const client of CLIENTS) {
  for (const upstreamStatus of [429, 500]) {
    test(`${client.name}: ${String(upstreamStatus)} → 503 SSVSLF0002 sin reintento`, async () => {
      status = upstreamStatus;
      await assertUnavailable(client.call, `${client.name} ${String(upstreamStatus)}`);
      assert.equal(calls, 1, "un solo intento");
    });
  }
  for (const upstreamStatus of [502, 503, 504]) {
    test(`${client.name}: ${String(upstreamStatus)} → reintento acotado y 503 SSVSLF0002`, async () => {
      status = upstreamStatus;
      await assertUnavailable(client.call, `${client.name} ${String(upstreamStatus)}`);
      assert.equal(calls, MAX_TRANSIENT_ATTEMPTS, "reintento de transitorios");
    });
  }
}
