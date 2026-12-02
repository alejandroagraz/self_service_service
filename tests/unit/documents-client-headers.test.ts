/**
 * MD-5, DEC-59 b / guardian C-7: el BFF NUNCA envía `X-Acting-User-Id` a documents. La ruta interna de
 * contenido de documents solo registraría un acceso si recibiera esa cabecera (gancho futuro, no
 * implementado en MD-5); la evidencia del equipo la audita SOLO el BFF (`overtime_request.evidence_accessed`).
 * Si el cliente empezara a enviarla, el mismo acceso quedaría registrado dos veces.
 *
 * Se ejercita CADA método público de `DocumentsClient` (todos pasan por `headers(...)`) contra un
 * servidor local que captura las cabeceras recibidas; tampoco viaja el token del usuario.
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
const received: { path: string; headers: IncomingHttpHeaders }[] = [];

before(async () => {
  server = createServer((req, res) => {
    received.push({ path: req.url ?? "", headers: req.headers });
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
  const client = new DocumentsClient(
    baseUrl,
    "read-key",
    "upload-key",
    2_000,
    10_000,
    { headersTimeoutMs: 2_000, idleMs: 10_000, maxDurationMs: 30_000 },
    { recordAbort: () => undefined },
  );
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

  assert.equal(received.length, 6, received.map((call) => call.path).join(", "));
  for (const call of received) {
    assert.equal(call.headers["x-acting-user-id"], undefined, call.path);
    assert.equal(call.headers.authorization, undefined, call.path);
    // Sí viajan las cabeceras de confianza del propio servicio.
    assert.equal(typeof call.headers["x-internal-api-key"], "string", call.path);
    assert.equal(typeof call.headers["x-tenant-id"], "string", call.path);
  }
});
