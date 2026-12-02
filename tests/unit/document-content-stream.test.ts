/**
 * A7 (MD-4, guardian C-1…C-5): vigilancia de la descarga de contenido desde documents
 * (`DocumentsClient.openContent` + `IdleTimeoutStream`) contra un servidor HTTP REAL en localhost, con
 * plazos pequeños inyectados:
 *
 *   a) cota actual medida: un cuerpo colgado consumido SIN vigilancia sigue colgado pasado el plazo;
 *   b) inactividad de documents → el stream falla y el socket hacia el servidor se cierra (`idle`);
 *   c) consumidor parado más que el plazo de inactividad pero menos que el techo → NO dispara;
 *   d) consumidor parado más que el techo → dispara `deadline`;
 *   e) el consumidor destruye el stream (corte del navegador; también a través de Fastify) → el socket
 *      aguas arriba se cierra (`client_closed`);
 *   f) timeout de cabeceras → UN solo intento y `SSVSLF0002` (un 503 o un reset sí se reintentan);
 *   g) descarga completa → ningún temporizador colgado;
 *   h) MD-5 C-8: `discard()` del BFF (rastro de auditoría no persistido) → el socket aguas arriba se
 *      cierra y NO cuenta como corte (ni `client_closed` ni plazo).
 */
import "../support/test-env";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

import Fastify from "fastify";

import type { ContentErrorKeys } from "../../src/modules/self-portal/application/ports/documents-client.port";
import { isAppError } from "../../src/shared/errors/app-error";
import {
  DocumentsClient,
  type DocumentContentLimits,
} from "../../src/shared/infrastructure/http/documents-client";
import type { DocumentStreamAbortReason } from "../../src/shared/infrastructure/http/idle-timeout-stream";

type Mode = "hang" | "full" | "noHeaders" | "unavailable" | "reset";

const CHUNK = Buffer.alloc(16 * 1024, 0x41);
/** Cuerpo grande (1 MiB): no cabe en los búferes de la etapa, así que un consumidor parado la llena. */
const BIG_BODY_BYTES = 1024 * 1024;
const SMALL_BODY_BYTES = 256 * 1024;

let server: Server;
let baseUrl = "";
let mode: Mode = "full";
let bodyBytes = SMALL_BODY_BYTES;
let calls = 0;
/** Se resuelve cuando se cierra el socket de la ÚLTIMA petición recibida. */
let upstreamSocketClosed: Promise<void> = Promise.resolve();

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Escribe `total` bytes respetando la contrapresión y termina. */
const writeBody = (res: ServerResponse, total: number): void => {
  let sent = 0;
  const pump = (): void => {
    while (sent < total) {
      const size = Math.min(CHUNK.length, total - sent);
      sent += size;
      if (!res.write(CHUNK.subarray(0, size))) {
        res.once("drain", pump);
        return;
      }
    }
    res.end();
  };
  pump();
};

const handle = (req: IncomingMessage, res: ServerResponse): void => {
  calls += 1;
  upstreamSocketClosed = new Promise((resolve) => {
    req.socket.once("close", () => resolve());
  });
  switch (mode) {
    case "noHeaders":
      // No responde nunca: el BFF debe rendirse por su plazo de cabeceras.
      return;
    case "reset":
      req.socket.destroy();
      return;
    case "unavailable":
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, code: "DOCCOM0004", data: null }));
      return;
    case "hang":
      // Cabeceras + una parte del cuerpo y silencio (documents o la red colgados).
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": String(SMALL_BODY_BYTES),
      });
      res.write(CHUNK);
      return;
    case "full":
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": String(bodyBytes),
      });
      writeBody(res, bodyBytes);
      return;
  }
};

before(async () => {
  server = createServer(handle);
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

beforeEach(() => {
  mode = "full";
  bodyBytes = SMALL_BODY_BYTES;
  calls = 0;
});

const caller = { tenantId: randomUUID(), employeeId: randomUUID() };
const ERRORS: ContentErrorKeys = {
  notFound: "SELF_PAYSLIP_NOT_FOUND",
  pending: "SELF_PAYSLIP_DOCUMENT_PENDING",
};

const clientWith = (
  limits: Partial<DocumentContentLimits>,
): { client: DocumentsClient; aborts: DocumentStreamAbortReason[] } => {
  const aborts: DocumentStreamAbortReason[] = [];
  const client = new DocumentsClient(
    baseUrl,
    "read-key",
    "upload-key",
    2_000,
    10_000,
    { headersTimeoutMs: 2_000, idleMs: 5_000, maxDurationMs: 10_000, ...limits },
    { recordAbort: (reason) => aborts.push(reason) },
  );
  return { client, aborts };
};

/** Lee el stream entero; resuelve con los bytes leídos o rechaza con el error del stream. */
const drain = async (stream: Readable): Promise<number> => {
  let total = 0;
  for await (const chunk of stream) {
    total += (chunk as Buffer).length;
  }
  return total;
};

/** `true` si la promesa se resuelve antes de `ms`. */
const settlesWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(isAppError(error), String(error));
    return error.code;
  }
  assert.fail("se esperaba un AppError");
};

test("a) cota actual: un cuerpo colgado consumido SIN vigilancia sigue colgado pasado el plazo", async () => {
  mode = "hang";
  const controller = new AbortController();
  // Lo que hacía `openContent` antes de A7: `Readable.fromWeb` del cuerpo, sin plazo tras las cabeceras.
  const response = await fetch(`${baseUrl}/content`, { signal: controller.signal });
  assert.equal(response.status, 200);
  const stream = Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>);
  const reading = drain(stream);
  const socketClosed = upstreamSocketClosed;

  // 3 veces el plazo de inactividad que se inyecta en b): ni el stream ni el socket se mueven. La
  // cota real queda en el `bodyTimeout` de undici (300 s) con documents colgado, y ninguna con un
  // navegador lento.
  assert.equal(await settlesWithin(reading, 450), false, "el stream no debería haber terminado");
  assert.equal(await settlesWithin(socketClosed, 1), false, "el socket no debería haberse cerrado");

  controller.abort();
  stream.destroy();
  await reading.catch(() => undefined);
  await socketClosed;
});

test("b) documents deja de enviar bytes: el stream falla tras el plazo y el socket se cierra (idle)", async () => {
  mode = "hang";
  const { client, aborts } = clientWith({ idleMs: 150, maxDurationMs: 5_000 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);
  const socketClosed = upstreamSocketClosed;
  const started = Date.now();

  const code = await codeOf(drain(content.stream));
  const elapsed = Date.now() - started;

  assert.equal(code, "SSVSLF0002");
  assert.ok(elapsed >= 140 && elapsed < 2_000, `cortó a los ${String(elapsed)} ms`);
  assert.equal(await settlesWithin(socketClosed, 1_000), true, "el socket aguas arriba sigue abierto");
  assert.deepEqual(aborts, ["idle"]);
  assert.equal(calls, 1);
});

test("c) consumidor parado más que el plazo de inactividad y menos que el techo: NO dispara", async () => {
  bodyBytes = BIG_BODY_BYTES;
  const { client, aborts } = clientWith({ idleMs: 150, maxDurationMs: 3_000 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);

  // Contrapresión: nadie lee durante 4 plazos de inactividad.
  await sleep(600);
  assert.equal(content.stream.destroyed, false, "la contrapresión no debe contar como inactividad");

  assert.equal(await drain(content.stream), BIG_BODY_BYTES);
  assert.deepEqual(aborts, []);
});

test("d) consumidor parado más que el techo total: dispara deadline y cierra el socket", async () => {
  bodyBytes = BIG_BODY_BYTES;
  const { client, aborts } = clientWith({ idleMs: 150, maxDurationMs: 400 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);
  const socketClosed = upstreamSocketClosed;
  const failed = new Promise<unknown>((resolve) => {
    content.stream.once("error", resolve);
  });

  // Nadie lee: el techo SÍ cuenta la contrapresión.
  assert.equal(await settlesWithin(failed, 2_000), true, "el techo total no disparó");
  const error = await failed;
  assert.ok(isAppError(error));
  assert.equal(error.code, "SSVSLF0002");
  assert.deepEqual(aborts, ["deadline"]);
  assert.equal(await settlesWithin(socketClosed, 1_000), true, "el socket aguas arriba sigue abierto");
});

test("e) el consumidor destruye el stream (corte del navegador): el socket aguas arriba se cierra", async () => {
  mode = "hang";
  const { client, aborts } = clientWith({ idleMs: 5_000, maxDurationMs: 10_000 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);
  const socketClosed = upstreamSocketClosed;

  // Llega el primer trozo y el consumidor se va (Fastify hace `payload.destroy()` sin error).
  await new Promise<void>((resolve) => {
    content.stream.once("data", () => resolve());
  });
  content.stream.destroy();

  assert.equal(await settlesWithin(socketClosed, 1_000), true, "el socket aguas arriba sigue abierto");
  assert.deepEqual(aborts, ["client_closed"]);
});

test("e') a través de Fastify: el navegador corta la descarga y el socket hacia documents se cierra", async () => {
  mode = "hang";
  const { client, aborts } = clientWith({ idleMs: 5_000, maxDurationMs: 10_000 });
  const app = Fastify({ logger: false });
  app.get("/download", async (_request, reply) => {
    const content = await client.openContent(caller, randomUUID(), ERRORS);
    return reply.status(200).header("content-type", "application/pdf").send(content.stream);
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const port = (app.server.address() as AddressInfo).port;
    let upstreamClosed: Promise<void> = Promise.resolve();
    await new Promise<void>((resolve, reject) => {
      const request = get(`http://127.0.0.1:${String(port)}/download`, (response) => {
        response.once("data", () => {
          upstreamClosed = upstreamSocketClosed;
          // El navegador cierra la pestaña a mitad de descarga.
          request.destroy();
          resolve();
        });
      });
      request.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") {
          reject(error);
        }
      });
    });
    assert.equal(await settlesWithin(upstreamClosed, 1_000), true, "el socket aguas arriba sigue abierto");
    assert.deepEqual(aborts, ["client_closed"]);
  } finally {
    await app.close();
  }
});

test("f) timeout de cabeceras: un solo intento, sin reintento, y SSVSLF0002", async () => {
  mode = "noHeaders";
  const { client, aborts } = clientWith({ headersTimeoutMs: 200 });
  const started = Date.now();
  const code = await codeOf(client.openContent(caller, randomUUID(), ERRORS));
  const elapsed = Date.now() - started;

  assert.equal(code, "SSVSLF0002");
  assert.ok(elapsed >= 190 && elapsed < 1_500, `se rindió a los ${String(elapsed)} ms`);
  // Más que el mayor backoff interno: ningún reintento tardío.
  await sleep(500);
  assert.equal(calls, 1);
  assert.deepEqual(aborts, []);
});

for (const transient of ["unavailable", "reset"] as const) {
  test(`f') ${transient === "unavailable" ? "503" : "conexión cortada sin respuesta"}: sí se reintenta (3 intentos) antes de SSVSLF0002`, async () => {
    mode = transient;
    const { client } = clientWith({ headersTimeoutMs: 1_000 });
    const code = await codeOf(client.openContent(caller, randomUUID(), ERRORS));
    assert.equal(code, "SSVSLF0002");
    assert.equal(calls, 3);
  });
}

test("g) descarga completa: sin temporizadores colgados ni cortes registrados", async () => {
  const timers = (): number =>
    process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  const before = timers();
  // Plazos largos: si la vigilancia no limpiara sus temporizadores, quedarían activos (y el proceso
  // de test no terminaría hasta que vencieran).
  const { client, aborts } = clientWith({ idleMs: 60_000, maxDurationMs: 120_000 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);
  assert.equal(content.contentLength, SMALL_BODY_BYTES);
  assert.equal(await drain(content.stream), SMALL_BODY_BYTES);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  assert.equal(content.stream.destroyed, true);
  assert.equal(timers(), before, "quedaron temporizadores activos tras la descarga");
  assert.deepEqual(aborts, []);
});

test("h) discard del BFF antes de servir: el socket aguas arriba se cierra y no cuenta como corte", async () => {
  mode = "hang";
  const { client, aborts } = clientWith({ idleMs: 5_000, maxDurationMs: 10_000 });
  const content = await client.openContent(caller, randomUUID(), ERRORS);
  const socketClosed = upstreamSocketClosed;

  content.discard();
  content.discard(); // idempotente

  assert.equal(
    await settlesWithin(socketClosed, 1_000),
    true,
    "el socket aguas arriba sigue abierto",
  );
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(content.stream.destroyed, true);
  assert.deepEqual(aborts, [], "un descarte del BFF no es client_closed ni plazo vencido");
});
