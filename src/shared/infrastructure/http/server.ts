/**
 * Arranque del servidor HTTP (`ROLE=api` / `ROLE=all`): efectos de arranque + ensamblado.
 *
 * Lee los secretos del rol HTTP (clave interna ante identity y claves per-pair SALIENTES,
 * `http-secrets.ts`), registra el cliente de identity y los clientes hacia people/payroll/absences/
 * time/documents/talent (`registerOutboundClients`) y construye la aplicación con `createHttpApp`
 * (`app.ts`), pasándole el store de rate limiting sobre Redis. El ensamblado (plugins, compiladores,
 * OpenAPI y rutas) vive en `app.ts`, sin efectos de arranque, para que `scripts/check-openapi-dist.js`
 * lo construya igual desde `dist` y desde `src` (Lote 6.1A, C-207).
 */
import type { RateLimitPluginOptions } from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";

import { env } from "../../config/env";
import { loadHttpSecrets } from "../../config/http-secrets";
import { registerIdentityClient, registerOutboundClients } from "../../container";
import { contextLogger } from "../services/winston-logger";
import { createHttpApp } from "./app";
import { createRateLimitStore } from "./middlewares/rate-limit/rate-limit-store";

export { API_PREFIX, OPENAPI_DOCUMENT_ROUTE, REQUEST_TIMEOUT_MS } from "./app";

/**
 * El cliente Redis entra por parámetro y no se resuelve del contenedor: `main.ts` ya lo tiene en
 * `handles.redis`, el mismo criterio con el que `startWorkers` recibe el `DataSource`.
 */
export const buildHttpServer = async (redis: Redis): Promise<FastifyInstance> => {
  // Antes que nada: si una clave (interna o per-pair) falta o es inválida, el proceso no llega a
  // escuchar (rulebook §10.4). Se leen una sola vez; rotar una clave exige reiniciar.
  const secrets = loadHttpSecrets();
  registerIdentityClient(
    env.IDENTITY_INTERNAL_URL,
    secrets.internalApiKey,
    env.IDENTITY_VERIFY_TIMEOUT_MS,
  );
  // Clientes SALIENTES: people (pass-through del token, sin clave) + payroll/absences/time (confianza
  // per-pair, cada uno con SU clave dedicada). El rol worker no los registra (no sirve HTTP).
  registerOutboundClients(secrets);

  return createHttpApp({
    rateLimitStore: createRateLimitStore(
      redis,
      contextLogger("rate-limit"),
    ) as unknown as NonNullable<RateLimitPluginOptions["store"]>,
  });
};
