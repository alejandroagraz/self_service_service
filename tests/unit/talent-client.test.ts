/**
 * GAP-048 (Lote 4.6B, contrato B5/B8, C-69, C-73) — cliente del canal eNPS de talent contra un doble
 * HTTP local.
 *
 *   - Cabeceras: `x-service-name: self-service`, clave de LECTURA en `pending` y de ESCRITURA en
 *     `responses`, `x-tenant-id` y `x-employee-id`; el empleado NUNCA viaja en la URL ni en la query, y
 *     no se reenvía token de usuario ni `x-acting-user-id`.
 *   - POST: UN solo `fetch` (C-73). Timeout, red o 5xx → 503 `SSVSLF0002` sin reintento.
 *   - Mapeo por par exacto (status, código de talent): 409 `TALENP0005` → `SSVENP0001`; 404 `TALENP0001`
 *     y `TALENP0006` → `SSVENP0002`; 422 `TALENP0004` → `SSVENP0003`. Cualquier otro par (401
 *     `TALSVC0001`, 422 `TALCOM0001`, 400 `TALCOM0008`, código conocido con otro status) → 503.
 *   - `pending`: 404 `TALENP0006` → no elegible; 5xx → reintento acotado y 503; contrato roto → 503.
 */
import "../support/test-env";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AppError } from "../../src/shared/errors/app-error";
import { TalentClient } from "../../src/shared/infrastructure/http/talent-client";

const READ_KEY = "clave-lectura-talent";
const WRITE_KEY = "clave-escritura-talent";
/** Holgado: con toda la suite en paralelo, la primera conexión puede tardar más de 1 s. */
const TIMEOUT_MS = 2_000;
const CAMPAIGN = randomUUID();
const caller = { tenantId: randomUUID(), employeeId: randomUUID() };

interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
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
        res.end(JSON.stringify(answer.body));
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

const client = (): TalentClient => new TalentClient(baseUrl, READ_KEY, WRITE_KEY, TIMEOUT_MS);

const talentError = (status: number, code: string): Scripted => ({
  status,
  body: { success: false, statusCode: status, code, message: "error de talent", data: null },
});

const rejectsWith = async (promise: Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof AppError && error.code === code,
  );
};

const assertTrustedHeaders = (request: Received, apiKey: string): void => {
  assert.equal(request.headers["x-service-name"], "self-service");
  assert.equal(request.headers["x-internal-api-key"], apiKey);
  assert.equal(request.headers["x-tenant-id"], caller.tenantId);
  assert.equal(request.headers["x-employee-id"], caller.employeeId);
  assert.equal(request.headers.authorization, undefined, "no se reenvía el token del usuario");
  assert.equal(request.headers["x-acting-user-id"], undefined);
  // C-69: el empleado nunca en la URL ni en la query.
  assert.equal(request.url.includes(caller.employeeId), false);
  assert.equal(request.url.includes("?"), false);
};

// ───────────────────────────── pending (lectura) ─────────────────────────────

test("pending: cabeceras de confianza con la clave de LECTURA y empleado solo en cabecera", async () => {
  script = () => ({
    status: 200,
    body: {
      success: true,
      data: {
        campaigns: [
          {
            id: CAMPAIGN.toUpperCase(),
            title: "Clima Q4",
            startsOn: "2026-12-01",
            endsOn: "2026-12-15",
            extra: "se descarta",
          },
        ],
      },
    },
  });
  const result = await client().listPending(caller);
  assert.deepEqual(result, {
    eligible: true,
    campaigns: [{ id: CAMPAIGN, title: "Clima Q4", startsOn: "2026-12-01", endsOn: "2026-12-15" }],
  });
  assert.equal(received.length, 1);
  const [call] = received;
  assert.equal(call.method, "GET");
  assert.equal(call.url, "/api/v1/talent/internal/enps/pending");
  assertTrustedHeaders(call, READ_KEY);
});

test("pending: 404 TALENP0006 (empleado no ACTIVE) → no elegible", async () => {
  script = () => talentError(404, "TALENP0006");
  assert.deepEqual(await client().listPending(caller), { eligible: false });
  assert.equal(received.length, 1);
});

test("pending: 404 transversal (ruta inexistente) → 503, no se confunde con no elegible", async () => {
  script = () => talentError(404, "TALCOM0006");
  await rejectsWith(client().listPending(caller), "SSVSLF0002");
});

test("pending: 401 de clave → 503 sin reintento", async () => {
  script = () => talentError(401, "TALSVC0001");
  await rejectsWith(client().listPending(caller), "SSVSLF0002");
  assert.equal(received.length, 1);
});

test("pending: 503 → reintento acotado (3 intentos) y 503", async () => {
  script = () => talentError(503, "TALCOM0004");
  await rejectsWith(client().listPending(caller), "SSVSLF0002");
  assert.equal(received.length, 3);
});

test("pending: 500 o 429 → sin reintento (MD-11, D-MD11-5) y 503", async () => {
  for (const status of [500, 429]) {
    received.length = 0;
    script = () => talentError(status, "TALCOM0004");
    await rejectsWith(client().listPending(caller), "SSVSLF0002");
    assert.equal(received.length, 1, String(status));
  }
});

test("pending: contrato roto (fecha ilegible) → 503 sin reintento", async () => {
  script = () => ({
    status: 200,
    body: {
      success: true,
      data: {
        campaigns: [{ id: CAMPAIGN, title: "x", startsOn: "01/12/2026", endsOn: "2026-12-15" }],
      },
    },
  });
  await rejectsWith(client().listPending(caller), "SSVSLF0002");
  assert.equal(received.length, 1);
});

// ───────────────────────────── responses (escritura, C-73) ─────────────────────────────

test("responses: cabeceras con la clave de ESCRITURA, cuerpo { score, comment } y 201", async () => {
  script = () => ({ status: 201, body: { success: true, statusCode: 201, data: {} } });
  await client().submitResponse(caller, CAMPAIGN, { score: 9, comment: "Buen equipo" });
  assert.equal(received.length, 1);
  const [call] = received;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `/api/v1/talent/internal/enps/campaigns/${CAMPAIGN}/responses`);
  assertTrustedHeaders(call, WRITE_KEY);
  assert.equal(call.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(call.body), { score: 9, comment: "Buen equipo" });
});

test("responses: sin comentario, el campo no viaja", async () => {
  script = () => ({ status: 201, body: { success: true, data: {} } });
  await client().submitResponse(caller, CAMPAIGN, { score: 0, comment: null });
  assert.deepEqual(JSON.parse(received[0].body), { score: 0 });
});

test("responses: timeout → exactamente UN fetch y 503 (C-73)", async () => {
  script = () => ({ status: 201, body: { success: true, data: {} }, delayMs: TIMEOUT_MS + 1_000 });
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
  assert.equal(received.length, 1);
});

test("responses: 5xx → UN fetch y 503 (sin reintento)", async () => {
  script = () => talentError(500, "TALCOM0004");
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
  assert.equal(received.length, 1);
});

test("responses: talent inalcanzable (red) → 503", async () => {
  const unreachable = new TalentClient("http://127.0.0.1:1", READ_KEY, WRITE_KEY, TIMEOUT_MS);
  await rejectsWith(
    unreachable.submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
});

test("responses: 409 de dominio → SSVENP0001 «ya respondiste» (409), un solo fetch", async () => {
  script = () => talentError(409, "TALENP0005");
  await assert.rejects(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === "SSVENP0001" &&
      error.statusCode === 409 &&
      error.details.length === 0,
  );
  assert.equal(received.length, 1);
});

test("responses: 404 (TALENP0001 campaña, TALENP0006 empleado) → SSVENP0002; 422 TALENP0004 → SSVENP0003", async () => {
  for (const code of ["TALENP0001", "TALENP0006"]) {
    script = () => talentError(404, code);
    await rejectsWith(
      client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
      "SSVENP0002",
    );
  }
  script = () => talentError(422, "TALENP0004");
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVENP0003",
  );
});

test("responses: fallos del canal (401 TALSVC0001, 400 TALCOM0008) y código conocido con otro status → 503", async () => {
  for (const [status, code] of [
    [401, "TALSVC0001"],
    [400, "TALCOM0008"],
    [409, "TALENP0004"],
    [404, "TALENP0005"],
  ] as const) {
    script = () => talentError(status, code);
    await rejectsWith(
      client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
      "SSVSLF0002",
    );
  }
});

test("pending: 404 con otro código (TALENP0001, TALCOM0006) → 503, no «no elegible»", async () => {
  for (const code of ["TALENP0001", "TALCOM0006"]) {
    received = [];
    script = () => talentError(404, code);
    await rejectsWith(client().listPending(caller), "SSVSLF0002");
    assert.equal(received.length, 1);
  }
});

test("responses: 409/422 con código transversal TALCOM (fallo del canal) → 503", async () => {
  script = () => talentError(422, "TALCOM0001");
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
  script = () => talentError(409, "TALCOM0011");
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
});

test("responses: un 200 (otro 2xx) es contrato roto → 503", async () => {
  script = () => ({ status: 200, body: { success: true, data: {} } });
  await rejectsWith(
    client().submitResponse(caller, CAMPAIGN, { score: 7, comment: null }),
    "SSVSLF0002",
  );
});
