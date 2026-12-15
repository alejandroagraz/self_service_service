/**
 * Rutas sensibles (Lote 7.1, BJ-162, D-5 d): su sola presencia en un log revela un hecho que debe
 * quedar fuera de él. `POST /me/enps/:campaignId` es la participación de un empleado en una encuesta
 * eNPS anónima: una línea con método, URL (con el `campaignId`), estado y hora, cruzada con el log de
 * identity o del proxy, desanonimiza la respuesta.
 *
 * Lista CERRADA de plantillas (`request.routeOptions.url`) + método. Para una ruta de la lista:
 *  - el hook `onResponse` (`app.ts`) NO emite el log `request` (la métrica Prometheus se conserva: su
 *    etiqueta `route` es la plantilla, agregada y sin IP);
 *  - `error-handler.ts` no emite nada para un 4xx (regla de negocio, validación, JSON roto, 404) y un
 *    5xx sale sin URL, sin mensaje y sin pila, con `route: "[sensitive]"`, `method` y `errorCode`.
 *
 * La plantilla se escribe literal (no con `API_PREFIX` de `app.ts`: `app.ts` importa este módulo a
 * través de `error-handler.ts` y la importación circular la dejaría en `undefined`). El test
 * `tests/http/sensitive-route-logs.test.ts` exige que cada plantilla exista entre las rutas
 * registradas: un renombrado de la ruta rompe el test, no la protección en silencio.
 */
import type { FastifyRequest } from "fastify";

export interface SensitiveRoute {
  readonly method: "POST";
  /** Plantilla completa, con prefijo, tal como la expone `request.routeOptions.url`. */
  readonly url: string;
}

export const SENSITIVE_ROUTES: readonly SensitiveRoute[] = [
  { method: "POST", url: "/api/v1/self-service/me/enps/:campaignId" },
];

/** Valor de `route` en el único log (5xx) que deja una ruta sensible. */
export const SENSITIVE_ROUTE_LABEL = "[sensitive]";

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Plantilla → patrón de ruta concreta (`:param` = un segmento; barra final opcional). */
const toPathPattern = (template: string): RegExp =>
  new RegExp(
    `^${template
      .split("/")
      .map((segment) => (segment.startsWith(":") ? "[^/]+" : escapeRegExp(segment)))
      .join("/")}/?$`,
  );

const PATTERNS = SENSITIVE_ROUTES.map((route) => ({
  ...route,
  pattern: toPathPattern(route.url),
}));

/**
 * ¿La petición va a una ruta sensible? Por plantilla si el router la resolvió; si no (404 o error del
 * router, sin `routeOptions.url`), por la ruta concreta contra el patrón de la plantilla.
 */
export const isSensitiveRequest = (request: FastifyRequest): boolean => {
  const method = request.method.toUpperCase();
  const template = request.routeOptions?.url;
  const path = request.url.split("?", 1)[0] ?? "";
  return PATTERNS.some(
    (route) =>
      route.method === method &&
      (template === undefined ? route.pattern.test(path) : template === route.url),
  );
};
