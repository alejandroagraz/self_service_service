/**
 * Ensamblado de la aplicación Fastify 5 (plugins, compiladores, documentación OpenAPI y rutas), SIN
 * efectos de arranque: no lee secretos, no registra clientes en el contenedor y no abre Redis,
 * PostgreSQL ni RabbitMQ. Eso lo hace `server.ts` (`buildHttpServer`). La separación (Lote 6.1A,
 * guardian C-207; mismo criterio que `payroll_service/src/shared/infrastructure/http/app.ts`) permite
 * que `scripts/check-openapi-dist.js` construya EXACTAMENTE la misma aplicación desde `dist` y desde
 * `src`, y que los tests de `tests/http` y `tests/contract` ejerciten el mismo ensamblado de rutas,
 * hooks y manejadores de error que producción.
 *
 * Transversales obligatorios del rulebook §10: Helmet, CORS restringido y rate limiting
 * distribuido. Todas las rutas de negocio cuelgan de `/api/v1/self-service` (§16).
 *
 * `self_service` es un BFF/agregador: es LLAMANTE de servicios hermanos, no callee de rutas internas.
 * Por eso NO registra ningún preHandler de "servicio de confianza" entrante. Sus clientes SALIENTES
 * (identity y people/payroll/absences/time/documents/talent, con sus claves per-pair) los registra en
 * el contenedor quien llama a la fábrica: `buildHttpServer` en producción, el arnés en los tests y el
 * check con claves canario. La fábrica EXIGE que estén (`assertContainerReady`): nunca arranca a medias.
 *
 * OpenAPI (DEC-16 = A): los `schema` de ruta son SOLO documentación. El validador de Fastify queda
 * desactivado (`setValidatorCompiler`: class-validator sigue siendo el único validador y el 422 con
 * `code` no cambia por un 400 de ajv) y el serializador por esquema también (`setSerializerCompiler`:
 * `JSON.stringify` tal cual, sin recortar campos con fast-json-stringify).
 */
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit, { type RateLimitPluginOptions } from "@fastify/rate-limit";
import Fastify, { LogController, type FastifyInstance } from "fastify";

import { corsOrigins, env } from "../../config/env";
import { container, TOKENS } from "../../container";
import { childLogger } from "../../logger/logger";
import { registerEnpsPortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/enps-portal.routes";
import { registerDocumentsPortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/documents-portal.routes";
import { registerSignaturesPortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/signatures-portal.routes";
import { registerOvertimePortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/overtime-portal.routes";
import { registerSelfPortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/self-portal.routes";
import { registerTasksPortalRoutes } from "../../../modules/self-portal/infrastructure/http/routes/tasks-portal.routes";
import { registerAuthentication } from "./middlewares/authentication.middleware";
import {
  OPENAPI_DOCUMENT_PATH,
  registerOpenapi,
  registerOpenapiDocumentRoute,
} from "./openapi/openapi";
import { frameworkErrorHandler, registerErrorHandler } from "./error-handler";
import { type DocumentStreamMetrics, HttpMetrics, METRICS_ROUTE } from "./metrics";
import { rateLimitErrorResponse } from "./middlewares/rate-limit/ip-rate-limit";
import { ipRateLimitKey } from "./middlewares/rate-limit/rate-limit-keys";
import { registerPortalUserRateLimit } from "./middlewares/rate-limit/portal-user-rate-limit";
import { isSensitiveRequest } from "./sensitive-routes";

export const API_PREFIX = "/api/v1/self-service";

/** Documento OpenAPI publicado. SOLO red interna (Traefik debe excluirlo). */
export const OPENAPI_DOCUMENT_ROUTE = `${API_PREFIX}${OPENAPI_DOCUMENT_PATH}`;

/**
 * Plazo máximo para recibir una petición COMPLETA (cabeceras y cuerpo), en ms. Sin él (Fastify: 0) una
 * subida de evidencia lenta quedaría colgada en el BFF. Cadena de plazos (guardian C-1): Traefik 180 s
 * ≥ este 170 s ≥ `DOCUMENTS_UPLOAD_TIMEOUT_MS` 165 s ≥ documents 150 s.
 */
export const REQUEST_TIMEOUT_MS = 170_000;

/**
 * Valor EXPLÍCITO de `rateLimitStore` para quien no tiene Redis (tests y `check:openapi-dist`): el
 * store en memoria por defecto de `@fastify/rate-limit`. Producción (`server.ts`) pasa siempre el
 * store distribuido; ningún llamador cae en silencio al de memoria (Lote 6.1A, R8.5).
 */
export const IN_MEMORY_RATE_LIMIT_STORE = "in-memory" as const;

export interface HttpAppDeps {
  /**
   * Store del limitador global: el distribuido (Redis con repliegue en memoria, `server.ts`) o
   * `IN_MEMORY_RATE_LIMIT_STORE` (solo tests y verificación del documento OpenAPI). OBLIGATORIO.
   */
  readonly rateLimitStore:
    NonNullable<RateLimitPluginOptions["store"]> | typeof IN_MEMORY_RATE_LIMIT_STORE;
}

/**
 * Dependencias que las rutas resuelven del contenedor al registrarse (controllers `@singleton` y sus
 * casos de uso). Las registra quien llama a la fábrica; si falta alguna, la fábrica no arranca.
 */
const REQUIRED_CONTAINER_TOKENS: Readonly<Record<string, symbol>> = {
  Logger: TOKENS.Logger,
  Clock: TOKENS.Clock,
  IdGenerator: TOKENS.IdGenerator,
  UnitOfWork: TOKENS.UnitOfWork,
  IdentityClient: TOKENS.IdentityClient,
  PeopleClient: TOKENS.PeopleClient,
  PeopleInternalClient: TOKENS.PeopleInternalClient,
  PayrollClient: TOKENS.PayrollClient,
  AbsencesClient: TOKENS.AbsencesClient,
  TimeClient: TOKENS.TimeClient,
  WorkSessionClient: TOKENS.WorkSessionClient,
  OvertimeClient: TOKENS.OvertimeClient,
  DocumentsClient: TOKENS.DocumentsClient,
  EnpsClient: TOKENS.EnpsClient,
  DocumentStreamMetrics: TOKENS.DocumentStreamMetrics,
};

const assertContainerReady = (): void => {
  const missing = Object.entries(REQUIRED_CONTAINER_TOKENS)
    .filter(([, token]) => !container.isRegistered(token))
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `createHttpApp: faltan en el contenedor ${missing.join(", ")} (los registra quien construye la aplicación).`,
    );
  }
};

const log = childLogger("fastify");

/**
 * Ensamblado de Fastify sin efectos de arranque: no lee secretos ni registra clientes en el
 * contenedor (lo hace `buildHttpServer`). Exige que el contenedor ya tenga los clientes.
 */
export const createHttpApp = async (deps: HttpAppDeps): Promise<FastifyInstance> => {
  assertContainerReady();
  // Los cortes de las descargas de documents (A7) los cuenta el cliente, registrado antes que el
  // servidor; su contador se expone en este mismo registro.
  const metrics = new HttpMetrics([
    container.resolve<DocumentStreamMetrics>(TOKENS.DocumentStreamMetrics),
  ]);

  const app = Fastify({
    logger: false,
    // Solo Traefik es de confianza (rulebook §10.3): `request.ip` es el primer salto NO confiable
    // desde el socket. Con `true` sería el valor más a la izquierda de `X-Forwarded-For`.
    trustProxy: env.TRUSTED_PROXY_IPS,
    bodyLimit: 256 * 1024,
    requestTimeout: REQUEST_TIMEOUT_MS,
    logController: new LogController({ disableRequestLogging: true }),
    // URL mala, parámetro demasiado largo y restricción asíncrona: sin esto el router los responde
    // con su propio JSON, sin `code` del catálogo (ver `error-handler.ts`).
    frameworkErrors: (error, request, reply) => {
      frameworkErrorHandler(error, request, reply);
      metrics.observeFrameworkError(request, reply);
    },
  });

  // Esquemas de ruta = documentación (DEC-16 = A): ni validan ni recortan la respuesta (ver cabecera).
  // JUSTO tras crear la instancia, antes de cualquier `register`/`addHook` (C-204, R8.1).
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => JSON.stringify);

  // Antes de cualquier ruta, también de la `OPTIONS *` que registra `@fastify/cors` (Lote 6.1A): el
  // plugin `@fastify/swagger` y el inventario de rutas escuchan `onRoute`.
  const openapi = await registerOpenapi(app);

  await app.register(helmet, { contentSecurityPolicy: false });

  const origins = corsOrigins();
  await app.register(cors, {
    origin: origins.length > 0 ? origins : false,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
  });

  /**
   * Rate limiting distribuido (rulebook §10.1). `store` propio (no `redis`) con repliegue en
   * memoria y degradación ruidosa; `keyGenerator` explícito (IP); `skipOnError: true` para que una
   * caída de Redis no devuelva 500 en todas las rutas.
   */
  await app.register(rateLimit, {
    global: true,
    max: env.GLOBAL_RATE_LIMIT_MAX,
    timeWindow: env.GLOBAL_RATE_LIMIT_WINDOW_MS,
    ...(deps.rateLimitStore === IN_MEMORY_RATE_LIMIT_STORE ? {} : { store: deps.rateLimitStore }),
    keyGenerator: ipRateLimitKey,
    skipOnError: true,
    errorResponseBuilder: rateLimitErrorResponse,
  });

  // Mini-lote MD-11 (D-MD11-4): límite por usuario al final de la cadena de preHandlers de cada ruta
  // (tras `authenticate`). Después del plugin (usa su store) y antes de cualquier ruta.
  registerPortalUserRateLimit(app, {
    max: env.PORTAL_USER_RATE_LIMIT_MAX,
    timeWindowMs: env.PORTAL_USER_RATE_LIMIT_WINDOW_MS,
  });

  registerAuthentication(app);
  registerErrorHandler(app);
  // `/health` y `/metrics` quedan FUERA del limitador (`rateLimit: false`). `/metrics` no se expone
  // por Traefik ni lleva autenticación: solo publica recuentos, sin tenants, usuarios ni IPs.
  app.get("/health", { config: { rateLimit: false } }, async (_request, reply) =>
    reply.status(200).send({ status: "ok", service: env.SERVICE_NAME, role: env.ROLE }),
  );

  app.get(METRICS_ROUTE, { config: { rateLimit: false } }, async (_request, reply) =>
    reply
      .status(200)
      .header("content-type", metrics.registry.contentType)
      .send(await metrics.registry.metrics()),
  );

  await app.register(
    async (scope) => {
      registerSelfPortalRoutes(scope);
      registerOvertimePortalRoutes(scope);
      registerDocumentsPortalRoutes(scope);
      registerSignaturesPortalRoutes(scope);
      registerEnpsPortalRoutes(scope);
      registerTasksPortalRoutes(scope);
      registerOpenapiDocumentRoute(scope, openapi);
    },
    { prefix: API_PREFIX },
  );

  // Las métricas se miden en el único `onResponse`, para contar también lo que responden los hooks
  // (401/403 de autenticación, 429 de los limitadores). Un fallo al medir no afecta a la petición.
  app.addHook("onResponse", async (request, reply) => {
    if (request.routeOptions.url === METRICS_ROUTE) {
      return;
    }
    try {
      metrics.observe(request, reply);
    } catch (error) {
      log.warn("No se pudo registrar la métrica de la petición.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Ruta sensible (BJ-162, D-5 d: la participación eNPS): sin log `request`; la métrica se conserva.
    if (isSensitiveRequest(request)) {
      return;
    }
    log.info("request", {
      method: request.method,
      url: request.url,
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
    });
  });

  return app;
};
