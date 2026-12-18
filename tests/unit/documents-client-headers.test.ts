/**
 * MD-5, DEC-59 b / guardian C-7: el BFF NUNCA envía `X-Acting-User-Id` a documents. La ruta interna de
 * contenido de documents solo registraría un acceso si recibiera esa cabecera (gancho futuro, no
 * implementado en MD-5); la evidencia del equipo la audita SOLO el BFF (`overtime_request.evidence_accessed`).
 * Si el cliente empezara a enviarla, el mismo acceso quedaría registrado dos veces.
 *
 * Se ejercita CADA método público de `DocumentsClient` (todos pasan por `headers(...)`) contra un
 * servidor local que captura las cabeceras recibidas; tampoco viaja el token del usuario.
 *
 * Lote 8.3B (D-8.3-9): además, QUÉ clave usa cada llamada. Las entregas usan la de LECTURA para la
 * lista y el contenido y la de ESCRITURA SOLO para `open` y `acknowledge`.
 *
 * Lote 8.4A (brief común § 2.3): la firma usa la de LECTURA en bandeja, detalle y descargas y la de
 * ESCRITURA en `open`, `step-up`, `sign`, `approve` y `decline`; todas llevan `x-employee-id` y
 * `x-user-id`, y `x-client-ip` / `x-client-ua` solo si el llamador las trae.
 */
import "../support/test-env";

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";

import { DocumentsClient } from "../../src/shared/infrastructure/http/documents-client";

let server: Server;
let baseUrl = "";
const received: { method: string; path: string; headers: IncomingHttpHeaders }[] = [];

const READ_KEY = "read-key";
const SIGNATURE_USER = randomUUID();
const UPLOAD_KEY = "upload-key";

const newClient = (): DocumentsClient =>
  new DocumentsClient(
    baseUrl,
    READ_KEY,
    UPLOAD_KEY,
    2_000,
    10_000,
    { headersTimeoutMs: 2_000, idleMs: 10_000, maxDurationMs: 30_000 },
    { recordAbort: () => undefined },
  );

/** Llama a TODOS los métodos públicos del cliente (el resultado no importa aquí). */
const callEveryMethod = async (client: DocumentsClient): Promise<void> => {
  const caller = { tenantId: randomUUID(), employeeId: randomUUID() };
  const ignore = (): undefined => undefined;

  for (const options of [{}, { kind: "OVERTIME_EVIDENCE" as const }]) {
    const content = await client.openContent(
      caller,
      randomUUID(),
      { notFound: "SELF_DOCUMENT_NOT_FOUND", pending: "SELF_DOCUMENT_NOT_FOUND" },
      options,
    );
    content.stream.resume();
    await finished(content.stream);
  }
  await client.listEmployeeDocuments(caller, {}).catch(ignore);
  await client.getUploadPolicy(caller.tenantId, "EVIDENCE").catch(ignore);
  await client.verifyEvidence(caller, [randomUUID()]).catch(ignore);
  await client
    .uploadEvidence(caller, {
      body: Readable.from([Buffer.from("png")]),
      contentType: "image/png",
      encodedFileName: "captura.png",
      contentLength: 3,
    })
    .catch(ignore);
  await client.listEmployeeDeliveries(caller, { page: 1 }).catch(ignore);
  await client.openDelivery(caller, randomUUID()).catch(ignore);
  const delivery = await client.openDeliveryContent(caller, randomUUID());
  delivery.stream.resume();
  await finished(delivery.stream);
  await client.acknowledgeDelivery(caller, randomUUID()).catch(ignore);

  const signer = {
    ...caller,
    userId: SIGNATURE_USER,
    clientIp: "203.0.113.9",
    clientUserAgent: "UA",
  };
  const signerId = randomUUID();
  await client.listMySignatures(signer, { scope: "pending" }).catch(ignore);
  await client.getMySignature(signer, signerId).catch(ignore);
  await client.openMySignature(signer, signerId).catch(ignore);
  for (const variant of ["original", "final"] as const) {
    const content = await client.openMySignatureContent(signer, signerId, variant);
    content.stream.resume();
    await finished(content.stream);
  }
  await client.startMySignatureStepUp(signer, signerId).catch(ignore);
  const proof = { challengeId: randomUUID(), code: "123456" };
  await client.signMySignature(signer, signerId, { ...proof, typedName: "Ana" }).catch(ignore);
  await client.approveMySignature(signer, signerId, proof).catch(ignore);
  await client
    .declineMySignature({ ...signer, clientIp: null, clientUserAgent: null }, signerId, {
      reasonCode: "OTHER",
      comment: null,
    })
    .catch(ignore);
};

before(async () => {
  server = createServer((req, res) => {
    received.push({ method: req.method ?? "GET", path: req.url ?? "", headers: req.headers });
    req.resume();
    req.on("end", () => {
      if (/\/content(\?|$)/.test(req.url ?? "")) {
        res.writeHead(200, { "content-type": "application/pdf", "content-length": "3" });
        res.end("pdf");
        return;
      }
      // Status no reintentable: cada método termina en UN intento (el resultado no importa aquí).
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, code: "DOCCOM0006", data: null }));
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
    server.close(() => resolve());
  });
});

test("C-7: ningún método de DocumentsClient envía x-acting-user-id (ni authorization)", async () => {
  received.length = 0;
  await callEveryMethod(newClient());

  assert.equal(received.length, 19, received.map((call) => call.path).join(", "));
  for (const call of received) {
    assert.equal(call.headers["x-acting-user-id"], undefined, call.path);
    assert.equal(call.headers.authorization, undefined, call.path);
    // Sí viajan las cabeceras de confianza del propio servicio.
    assert.equal(typeof call.headers["x-internal-api-key"], "string", call.path);
    assert.equal(typeof call.headers["x-tenant-id"], "string", call.path);
  }
});

/** Ruta interna sin ids ni query, para comparar: `/internal/<x>/…` → plantilla con `:id`. */
const templateOf = (method: string, path: string): string =>
  `${method} ${path
    .split("?", 1)[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ":id")}`;

test("D-8.3-9 / C7 / 8.4A: clave de LECTURA o de ESCRITURA por llamada; escritura SOLO en evidencias, acciones de entrega y acciones de firma", async () => {
  received.length = 0;
  await callEveryMethod(newClient());

  const P = "/api/v1/documents/internal";
  const keys = received.map((call) => [
    templateOf(call.method, call.path),
    call.headers["x-internal-api-key"],
  ]);
  assert.deepEqual(keys, [
    [`GET ${P}/:id/content`, READ_KEY],
    [`GET ${P}/:id/content`, READ_KEY],
    [`GET ${P}/employees/:id/documents`, READ_KEY],
    [`GET ${P}/upload-policy`, READ_KEY],
    [`POST ${P}/evidence/verify`, UPLOAD_KEY],
    [`POST ${P}/evidence`, UPLOAD_KEY],
    [`GET ${P}/employees/:id/deliveries`, READ_KEY],
    [`POST ${P}/employees/:id/deliveries/:id/open`, UPLOAD_KEY],
    [`GET ${P}/employees/:id/deliveries/:id/content`, READ_KEY],
    [`POST ${P}/employees/:id/deliveries/:id/acknowledge`, UPLOAD_KEY],
    [`GET ${P}/signatures`, READ_KEY],
    [`GET ${P}/signatures/:id`, READ_KEY],
    [`POST ${P}/signatures/:id/open`, UPLOAD_KEY],
    [`GET ${P}/signatures/:id/content`, READ_KEY],
    [`GET ${P}/signatures/:id/final/content`, READ_KEY],
    [`POST ${P}/signatures/:id/step-up`, UPLOAD_KEY],
    [`POST ${P}/signatures/:id/sign`, UPLOAD_KEY],
    [`POST ${P}/signatures/:id/approve`, UPLOAD_KEY],
    [`POST ${P}/signatures/:id/decline`, UPLOAD_KEY],
  ]);
  // Las entregas llevan el empleado en la RUTA (§ 6.7), no en `x-employee-id`.
  for (const call of received.filter((c) => c.path.includes("/deliveries"))) {
    assert.equal(call.headers["x-employee-id"], undefined, call.path);
  }
});

test("Lote 8.4A: la firma lleva x-employee-id y x-user-id; IP y UA solo si el llamador las trae", async () => {
  received.length = 0;
  await callEveryMethod(newClient());

  const signatures = received.filter((call) => call.path.includes("/signatures"));
  assert.equal(signatures.length, 9);
  for (const call of signatures) {
    assert.equal(typeof call.headers["x-employee-id"], "string", call.path);
    assert.equal(call.headers["x-user-id"], SIGNATURE_USER, call.path);
  }
  const decline = signatures[signatures.length - 1];
  assert.equal(decline.headers["x-client-ip"], undefined, "null → sin cabecera");
  assert.equal(decline.headers["x-client-ua"], undefined, "null → sin cabecera");
  for (const call of signatures.slice(0, -1)) {
    assert.equal(call.headers["x-client-ip"], "203.0.113.9", call.path);
    assert.equal(call.headers["x-client-ua"], "UA", call.path);
  }
  // Las demás rutas no llevan las cabeceras de la firma.
  for (const call of received.filter((c) => !c.path.includes("/signatures"))) {
    assert.equal(call.headers["x-user-id"], undefined, call.path);
    assert.equal(call.headers["x-client-ip"], undefined, call.path);
  }
});
