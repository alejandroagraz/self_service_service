/**
 * Límite POR USUARIO de todo el portal (mini-lote MD-11, DEC-89, D-MD11-4).
 *
 * Desde MD-11, people y payroll cuentan al BFF en el cubo de su servicio (`svc:self-service`), no en el
 * de la IP de su contenedor. Ese cubo es compartido por todo el portal: sin un techo por usuario, una
 * sola cuenta abusiva (o un token robado) podría agotarlo para todos. Este límite es ese techo.
 *
 * ## Cómo se engancha
 *
 * Un hook `onRoute` AÑADE este preHandler al FINAL de la cadena de cada ruta, así que corre después de
 * `authenticate`/`requirePermission` de la propia ruta (los hooks de aplicación `preHandler` correrían
 * ANTES que los de la ruta, sin principal todavía). Si al llegar aquí no hay principal (rutas sin
 * autenticación: `/health`, `/metrics`, el documento OpenAPI), no cuenta: esas rutas ya tienen el
 * límite global por IP y ninguna llama a un servicio hermano.
 *
 * La clave es `user:portal:<tenant>:<usuario>` (prefijo propio, `user-rate-limit.ts`) y el 429 es el
 * mismo `SSVCOM0007` del resto de limitadores. Se suma al global por IP y a los límites propios por
 * ruta (p. ej. `evidence-upload`): cuentan todos.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from "fastify";

import { userRateLimit } from "./user-rate-limit";

export interface PortalUserRateLimitOptions {
  readonly max: number;
  readonly timeWindowMs: number;
}

type PortalPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** Marca del preHandler instalado (para los tests y para no instalarlo dos veces en la misma ruta). */
const INSTALLED = new WeakSet<object>();

export const isPortalUserRateLimit = (preHandler: unknown): boolean =>
  typeof preHandler === "function" && INSTALLED.has(preHandler);

/**
 * Registra el hook `onRoute` que instala el límite por usuario en TODAS las rutas que se registren a
 * partir de aquí. Debe llamarse DESPUÉS de registrar `@fastify/rate-limit` (usa su store) y ANTES de
 * registrar las rutas.
 */
export const registerPortalUserRateLimit = (
  app: FastifyInstance,
  options: PortalUserRateLimitOptions,
): void => {
  const check = userRateLimit(app, {
    name: "portal",
    max: options.max,
    timeWindowMs: options.timeWindowMs,
  });
  const preHandler: PortalPreHandler = async (request, reply) => {
    if (request.principal === undefined) {
      return;
    }
    await check(request, reply);
  };
  INSTALLED.add(preHandler);

  app.addHook("onRoute", (route: RouteOptions) => {
    const current = route.preHandler;
    if (current === undefined) {
      route.preHandler = [preHandler];
    } else if (Array.isArray(current)) {
      if (!current.some(isPortalUserRateLimit)) {
        route.preHandler = [...current, preHandler];
      }
    } else if (!isPortalUserRateLimit(current)) {
      route.preHandler = [current, preHandler];
    }
  });
};
