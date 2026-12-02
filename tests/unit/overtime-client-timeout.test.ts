/**
 * MD-6A I-5 — Plazo POR INTENTO del alta de excepción, independiente del global del cliente.
 *
 * Con un global corto (`timeoutMs`), el alta usa su propio plazo (`submitTimeoutMs`, 8 s en
 * producción: `OVERTIME_SUBMIT_TIMEOUT_MS`) y un people que tarda más que el global pero menos que el
 * del alta responde 201; las lecturas siguen con el global y agotan su plazo. El reintento y el mapeo
 * por red los cubre `tests/http/my-overtime.test.ts`.
 */
import "../support/test-env";

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AppError } from "../../src/shared/errors/app-error";
import {
  OVERTIME_SUBMIT_TIMEOUT_MS,
  OvertimeClient,
} from "../../src/shared/infrastructure/http/overtime-client";

const GLOBAL_TIMEOUT_MS = 100;
const SUBMIT_TIMEOUT_MS = 1_000;
const PEOPLE_DELAY_MS = 300;
const REQUEST_ID = randomUUID();

let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        if (res.destroyed) {
          return;
        }
        const created = req.method === "POST";
        res.writeHead(created ? 201 : 200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            created
              ? {
                  success: true,
                  data: {
                    id: REQUEST_ID,
                    status: "PENDING_SUPERVISOR_VALIDATION",
                    requestedMinutes: 60,
                    exceededLimits: [],
                  },
                }
              : { success: true, data: {} },
          ),
        );
      }, PEOPLE_DELAY_MS);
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

const caller = { tenantId: randomUUID(), actingUserId: randomUUID() };

test("el plazo del alta por defecto es 8 s, distinto del global de 3 s", () => {
  assert.equal(OVERTIME_SUBMIT_TIMEOUT_MS, 8_000);
});

test("el alta usa su plazo propio; las lecturas, el global", async () => {
  const client = new OvertimeClient(
    baseUrl,
    "clave-lectura",
    "clave-escritura",
    GLOBAL_TIMEOUT_MS,
    SUBMIT_TIMEOUT_MS,
  );
  const submitted = await client.submitException(caller, {
    employeeId: randomUUID(),
    startAt: new Date("2026-11-22T22:00:00.000Z"),
    endAt: new Date("2026-11-22T23:00:00.000Z"),
    justification: "Cierre del incidente fuera de turno.",
    evidenceDocumentIds: [],
  });
  assert.equal(submitted.id, REQUEST_ID);

  await assert.rejects(
    client.getBalance(caller, randomUUID()),
    (error: unknown) => error instanceof AppError && error.code === "SSVSLF0002",
  );
});
