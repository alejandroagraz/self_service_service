/**
 * Documento OpenAPI del servicio (DEC-16 = A, 01B GAP-026 §4) con `@fastify/swagger` en modo
 * dinámico: lo genera de los `schema` de las rutas (ver `route-schema.ts`), nunca a mano. Desde el
 * Lote 6.1A en modo **estricto**: toda ruta registrada, salvo la exclusión fija (`GET /health`,
 * `GET /metrics`, `OPTIONS *`), declara `schema`; lo exige `tests/contract/openapi-drift.test.ts`.
 *
 * - Los compiladores de esquemas (validador y serializador) se desactivan en `app.ts`, JUSTO tras
 *   `Fastify()` y antes de cualquier `register`/`addHook` (C-204, R8.1).
 * - `registerOpenapi(app)` debe llamarse ANTES de registrar las rutas (el plugin y el inventario
 *   escuchan `onRoute`). Las rutas sin `tags` (`/health`, `/metrics`, `OPTIONS *`) no aparecen
 *   (`hideUntagged`).
 * - `info.title` es una CONSTANTE (`OPENAPI_TITLE`, C-206), nunca `env.SERVICE_NAME`: el volcado no
 *   depende del entorno. Sin `servers`.
 * - `GET /api/v1/self-service/docs/openapi.json` sirve el documento PUBLICADO
 *   (`publishedOpenApiDocument`): sin las operaciones `x-internal: true` y sin `components.schemas`,
 *   `tags` ni `securitySchemes` huérfanos (C-205). Se genera en el arranque (`onReady`) y se cachea.
 *   Es de red interna, como `/metrics`: Traefik debe excluir esa ruta (cuelga del prefijo público del
 *   servicio). No hay swagger-ui.
 * - El inventario de rutas (`routeInventory`, referencias a las opciones REALES de cada ruta, con sus
 *   hooks) y el catálogo resumido (`routeCatalogOf`) permiten al test de deriva comparar
 *   `x-permission` con la guarda real por identidad (R8.3).
 */
import swagger from "@fastify/swagger";
import type { FastifyInstance, RouteOptions } from "fastify";

import { requiredPermissionOf } from "../middlewares/authentication.middleware";
import {
  BEARER_SECURITY_SCHEME,
  PUBLIC_PERMISSION,
  routeSchema,
  X_INTERNAL,
  type JsonSchema,
} from "./route-schema";

export const OPENAPI_DOCUMENT_PATH = "/docs/openapi.json";

/** Título del documento: constante (C-206), para que el volcado no dependa del entorno. */
export const OPENAPI_TITLE = "Fibex RRHH — self_service (portal del colaborador)";
export const OPENAPI_DESCRIPTION =
  "BFF del portal del empleado. Generado de los DTO y las rutas (DEC-16 = A). Cada operación declara su permiso en `x-permission`.";
/** Versión del contrato publicado: la de la ruta (`/api/v1`). */
export const OPENAPI_VERSION = "v1";

/**
 * Lista CERRADA de nombres de `components.schemas` publicables (D-3 reforzada). Vacía:
 * `route-schema.ts` pone todos los esquemas en línea, así que el documento no tiene componentes ni
 * `$ref`.
 */
export const ALLOWED_COMPONENTS: readonly string[] = [];

const HTTP_METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

export interface RouteRecord {
  readonly method: string;
  readonly url: string;
  readonly schema: JsonSchema | undefined;
  /** Permiso del preHandler `requirePermission` de la ruta, o `undefined` si no tiene. */
  readonly requiredPermission: string | undefined;
}

export interface OpenapiDocument {
  readonly openapi: string;
  readonly paths: Record<string, Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface OpenapiHandle {
  /** Documento publicado (sin operaciones `x-internal` ni huérfanos), generado una vez tras `ready`. */
  publishedDocument(): OpenapiDocument;
}

const catalogs = new WeakMap<FastifyInstance, RouteRecord[]>();
const inventories = new WeakMap<FastifyInstance, RouteOptions[]>();

/** Rutas registradas en `app` tras `registerOpenapi` (sin las HEAD automáticas). */
export const routeCatalogOf = (app: FastifyInstance): readonly RouteRecord[] =>
  catalogs.get(app) ?? [];

/**
 * Opciones REALES de cada ruta registrada en `app` desde `registerOpenapi`, en orden de registro
 * (incluye las HEAD). Son referencias, no copias: los plugins que las completan en su propio
 * `onRoute` (rate limiting añade sus `onRequest`) quedan visibles al leerlas después de `ready`.
 */
export const routeInventory = (app: FastifyInstance): readonly RouteOptions[] => {
  const inventory = inventories.get(app);
  if (inventory === undefined) {
    throw new Error("routeInventory: la instancia no pasó por registerOpenapi.");
  }
  return inventory;
};

const preHandlersOf = (route: RouteOptions): readonly unknown[] => {
  const { preHandler } = route;
  if (preHandler === undefined) {
    return [];
  }
  return Array.isArray(preHandler) ? preHandler : [preHandler];
};

type OpenApiObject = Record<string, unknown> & {
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown> & {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
  tags?: readonly { readonly name: string }[];
};

const COMPONENT_REF_PREFIX = "#/components/schemas/";

/** Nombres de componente referenciados (`$ref`) desde `node`. */
const collectComponentRefs = (node: unknown, found: Set<string>): Set<string> => {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectComponentRefs(item, found);
    }
  } else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string" && value.startsWith(COMPONENT_REF_PREFIX)) {
        found.add(value.slice(COMPONENT_REF_PREFIX.length));
      } else {
        collectComponentRefs(value, found);
      }
    }
  }
  return found;
};

/**
 * Documento PUBLICADO a partir del completo que genera `@fastify/swagger` (C-205; mismo criterio que
 * `payroll_service openapi.ts`): sin las operaciones `x-internal: true` (ni rutas vacías), sin
 * `servers`, sin componentes no alcanzables desde `paths` (cierre transitivo; si no queda ninguno,
 * sin `components.schemas`), sin esquemas de seguridad que ningún `security` cite y sin `tags` de nivel
 * superior que ninguna operación use.
 */
export const publishedOpenApiDocument = (full: unknown): OpenapiDocument => {
  const document = structuredClone(full) as OpenApiObject;
  delete document.servers;
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (
        HTTP_METHODS.has(method) &&
        typeof operation === "object" &&
        operation !== null &&
        (operation as JsonSchema)[X_INTERNAL] === true
      ) {
        delete item[method];
      }
    }
    if (!Object.keys(item).some((key) => HTTP_METHODS.has(key))) {
      delete document.paths[path];
    }
  }
  const operations = Object.values(document.paths).flatMap((item) =>
    Object.entries(item)
      .filter(([key]) => HTTP_METHODS.has(key))
      .map(([, operation]) => operation as Record<string, unknown>),
  );

  const components = document.components;
  if (components?.schemas !== undefined) {
    const schemas = components.schemas;
    const reachable = collectComponentRefs(document.paths, new Set<string>());
    const pending = [...reachable];
    while (pending.length > 0) {
      const name = pending.pop() as string;
      for (const ref of collectComponentRefs(schemas[name], new Set<string>())) {
        if (!reachable.has(ref)) {
          reachable.add(ref);
          pending.push(ref);
        }
      }
    }
    const kept = Object.entries(schemas).filter(([name]) => reachable.has(name));
    if (kept.length === 0) {
      delete components.schemas;
    } else {
      components.schemas = Object.fromEntries(kept);
    }
  }

  if (components?.securitySchemes !== undefined) {
    const used = new Set<string>();
    for (const operation of operations) {
      if (Array.isArray(operation.security)) {
        for (const requirement of operation.security as Record<string, unknown>[]) {
          for (const name of Object.keys(requirement)) {
            used.add(name);
          }
        }
      }
    }
    components.securitySchemes = Object.fromEntries(
      Object.entries(components.securitySchemes).filter(([name]) => used.has(name)),
    );
  }

  if (document.tags !== undefined) {
    const used = new Set(
      operations.flatMap((operation) =>
        Array.isArray(operation.tags) ? (operation.tags as string[]) : [],
      ),
    );
    document.tags = document.tags.filter((tag) => used.has(tag.name));
  }
  return document as unknown as OpenapiDocument;
};

export const registerOpenapi = async (app: FastifyInstance): Promise<OpenapiHandle> => {
  const catalog: RouteRecord[] = [];
  const inventory: RouteOptions[] = [];
  catalogs.set(app, catalog);
  inventories.set(app, inventory);
  app.addHook("onRoute", (route) => {
    inventory.push(route);
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const requiredPermission = preHandlersOf(route)
      .map(requiredPermissionOf)
      .find((permission) => permission !== undefined);
    for (const method of methods) {
      if (method === "HEAD") {
        continue;
      }
      catalog.push({
        method,
        url: route.url,
        schema: route.schema as JsonSchema | undefined,
        requiredPermission,
      });
    }
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.0.3",
      info: {
        title: OPENAPI_TITLE,
        description: OPENAPI_DESCRIPTION,
        version: OPENAPI_VERSION,
      },
      components: {
        securitySchemes: { [BEARER_SECURITY_SCHEME]: { type: "http", scheme: "bearer" } },
      },
    },
    hideUntagged: true,
  });

  let published: OpenapiDocument | null = null;
  const publishedDocument = (): OpenapiDocument => {
    published ??= publishedOpenApiDocument(app.swagger());
    return published;
  };
  // Generado en el arranque: un esquema roto aborta el `ready` en lugar de fallar en la 1.ª petición.
  app.addHook("onReady", async () => {
    publishedDocument();
  });
  return { publishedDocument };
};

/**
 * `GET /docs/openapi.json` dentro del scope con el prefijo del servicio. Sin guarda (`public`, en la
 * lista cerrada `PUBLIC_ROUTES` del test de deriva) y `x-internal`: solo red interna (Traefik la
 * excluye), así que no se publica a sí misma.
 */
export const registerOpenapiDocumentRoute = (
  scope: FastifyInstance,
  handle: OpenapiHandle,
): void => {
  scope.get(
    OPENAPI_DOCUMENT_PATH,
    {
      schema: routeSchema({
        operationId: "getSelfServiceOpenapiDocument",
        summary: "Documento OpenAPI publicado del servicio (red interna).",
        description:
          "Sin autenticación: solo red interna; Traefik debe excluir esta ruta. No incluye las operaciones x-internal.",
        tags: ["Docs"],
        permission: PUBLIC_PERMISSION,
        internal: true,
        response: {
          description: "Documento OpenAPI 3.0.",
          raw: { type: "object", additionalProperties: true },
        },
      }),
    },
    async (_request, reply) => reply.status(200).send(handle.publishedDocument()),
  );
};
