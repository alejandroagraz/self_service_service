/**
 * `schema` de Fastify por ruta para el OpenAPI (DEC-16 = A, 01B GAP-026 §4).
 *
 * Los esquemas se GENERAN de los DTO class-validator con `validationMetadatasToSchemas()` de
 * `class-validator-jsonschema` (el código es la fuente de verdad; nada se escribe a mano salvo el
 * envelope común `ResponseDto<T>`). Cada ruta documenta: `body`/`querystring`/`params`/`headers`, `response`
 * (envelope de éxito + un envelope de error por código HTTP, con los `code` reales del catálogo),
 * `tags`, `operationId`, `summary`, `security` y la extensión `x-permission` (la clave real de
 * `requirePermission`, o `public` / `internal`). Las rutas internas o de servicio llevan además
 * `x-internal: true` y se filtran del documento publicado (`openapi.ts`).
 *
 * SOLO DOCUMENTACIÓN, sin cambio de comportamiento: el servidor desactiva el validador de Fastify
 * (`setValidatorCompiler(() => () => true)`; class-validator/`validateDto` sigue siendo el único
 * validador y el 422 con `code` se mantiene) y su serializador por esquema
 * (`setSerializerCompiler(() => JSON.stringify)`; los `response` no recortan campos).
 *
 * Modo ESTRICTO (Lote 6.1A): TODA ruta registrada, salvo la exclusión fija (`GET /health`,
 * `GET /metrics`, `OPTIONS *`), lo lleva; lo exige `tests/contract/openapi-drift.test.ts`.
 *
 * Errores DERIVADOS (Lote 6.1A, R8.2/R8.8/R8.9): `routeSchema` añade solo, según el acceso y las
 * entradas, los que no dependen de la ruta (`derivedErrors`): 401/403/503 de sesión, 422 si valida
 * `params`/`querystring`/`body`/`headers`, 400/413/415 si lee un cuerpo JSON, 429 y 500 siempre. La
 * ruta solo declara los PROPIOS (`errors`).
 */
import { defaultMetadataStorage } from "class-transformer/cjs/storage";
import { getMetadataStorage, ValidationTypes } from "class-validator";
import { validationMetadatasToSchemas } from "class-validator-jsonschema";
import type { FastifySchema } from "fastify";

import { DEFINITIONS_REF_PREFIX } from "../../../application/dto-docs";
import { ERRORS, type ErrorKey } from "../../../errors/error-catalog";

export type JsonSchema = Record<string, unknown>;

/** Una clase DTO decorada con class-validator (su `name` es la clave del esquema generado). */
export type DtoClass = abstract new (...args: never[]) => object;

/**
 * `x-permission` de una ruta SIN guarda (ni `authenticate` ni `requirePermission`). Lista cerrada
 * `PUBLIC_ROUTES` en el test de deriva: hoy solo el propio documento OpenAPI (con `internal: true`).
 */
export const PUBLIC_PERMISSION = "public";
/** `x-permission` de una ruta que solo exige sesión (`authenticate`, sin clave de permiso). */
export const AUTHENTICATED_PERMISSION = "authenticated";
/**
 * Sin `internal` de servicio de confianza: `self_service` es un BFF LLAMANTE y no registra ningún
 * preHandler de confianza entrante (ver `app.ts`). Una ruta `x-permission: internal` no tendría la
 * guarda que la justifica, y el test de deriva la rechaza.
 */
export const BEARER_SECURITY_SCHEME = "bearerAuth";
export const X_PERMISSION = "x-permission";
export const X_INTERNAL = "x-internal";

export interface RouteDocs {
  readonly operationId: string;
  readonly summary: string;
  readonly description?: string;
  readonly tags: readonly [string, ...string[]];
  /** Clave real de `requirePermission`, `AUTHENTICATED_PERMISSION` o `PUBLIC_PERMISSION`. */
  readonly permission: string;
  /**
   * Ruta de red interna SIN guarda (`PUBLIC_PERMISSION`): hoy solo el propio documento OpenAPI. Se
   * marca `x-internal: true` y no se publica.
   */
  readonly internal?: true;
  /**
   * La ruta documenta entradas que su controller NO valida (no puede responder 422): sin el 422
   * derivado (R8.9). Deuda Baja; la acota la lista cerrada `UNVALIDATED_INPUTS` del test de deriva.
   */
  readonly unvalidatedInputs?: true;
  readonly body?: DtoClass;
  /**
   * Cuerpo BINARIO crudo (no JSON; excluyente con `body`): los media types admitidos van a
   * `consumes` y el esquema es `string`/`binary` (p. ej. la subida de evidencias, Lote 4.5A).
   */
  readonly rawBody?: { readonly contentTypes: readonly [string, ...string[]] };
  readonly querystring?: DtoClass;
  readonly params?: DtoClass;
  /** Cabeceras propias de la ruta (p. ej. `Idempotency-Key`); propiedades en minúsculas. */
  readonly headers?: DtoClass;
  readonly response: {
    readonly description: string;
    /** Status de éxito (200 por defecto; 201 en las altas). */
    readonly status?: 200 | 201;
    /** DTO del `data` del envelope `ResponseDto<T>`. */
    readonly data?: DtoClass;
    /**
     * `data` es una LISTA cuyos ítems son de alguna de estas clases (varias → `anyOf`, p. ej. según la
     * query) y el envelope lleva `meta.total`. Excluyente con `data`.
     */
    readonly list?: readonly [DtoClass, ...DtoClass[]];
    /**
     * Con `list`: listado PAGINADO; `meta` lleva `page`, `pageSize`, `total` y `totalPages` (C2) en
     * lugar de solo `total`.
     */
    readonly paginated?: boolean;
    /** Esquema de una respuesta 200 que NO usa el envelope (p. ej. el propio documento OpenAPI). */
    readonly raw?: JsonSchema;
  };
  /**
   * Claves PROPIAS del catálogo que la ruta puede responder; se agrupan por código HTTP. Las de
   * acceso, validación, cuerpo, limitador e interno se añaden solas (`derivedErrors`).
   */
  readonly errors?: readonly ErrorKey[];
}

/**
 * Errores que puede dar cualquier ruta autenticada (preHandlers y limitador global). Desde el Lote
 * 6.1A `routeSchema` los deriva solo (`derivedErrors`); se conserva para las rutas que ya los citan.
 */
export const AUTHENTICATED_ROUTE_ERRORS: readonly ErrorKey[] = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "IDENTITY_UNAVAILABLE",
  "RATE_LIMIT_EXCEEDED",
  "INTERNAL",
];

/**
 * **El documento NO puede depender de `design:type`** (Lote 6.1A, B-1/R2; mismo patrón que
 * `payroll_service/src/shared/infrastructure/http/openapi/route-schema.ts`). `class-validator-jsonschema`
 * lee `design:type` en dos conversores:
 *  - el genérico de `customValidation`, que usa para todo validador SIN conversor propio;
 *  - el de `@ValidateNested` sin `@Type`.
 * `tsc` emite `design:type` (`emitDecoratorMetadata`) y `tsx` no: el documento podría cambiar entre
 * `dist` y los tests. Aquí se sustituyen ambos conversores por lo que ya obtenía `tsx`: sin esquema
 * derivado del tipo TypeScript (lo describe el `@Doc`/`@JSONSchema` de la propiedad) y anidados SOLO
 * por `@Type(() => Clase)` o por la referencia por nombre de `Doc({ nested })`, puestos en línea. Así
 * `tsc` y `tsx` generan el mismo documento; lo comprueba `yarn check:openapi-dist`.
 */
interface ConverterMeta {
  readonly target: unknown;
  readonly propertyName: string;
}

const DESIGN_TYPE_FREE_CONVERTERS = {
  [ValidationTypes.CUSTOM_VALIDATION]: (): undefined => undefined,
  [ValidationTypes.NESTED_VALIDATION]: (meta: ConverterMeta): { $ref: string } | undefined => {
    if (typeof meta.target !== "function") {
      return undefined;
    }
    const typeMeta = defaultMetadataStorage.findTypeMetadata(meta.target, meta.propertyName);
    const child: unknown = typeMeta?.typeFunction();
    return typeof child === "function"
      ? { $ref: `${DEFINITIONS_REF_PREFIX}${child.name}` }
      : undefined;
  },
};

let generatedSchemas: Record<string, JsonSchema> = {};

const generateSchemas = (): Record<string, JsonSchema> =>
  validationMetadatasToSchemas({
    refPointerPrefix: DEFINITIONS_REF_PREFIX,
    classTransformerMetadataStorage: defaultMetadataStorage,
    additionalConverters: DESIGN_TYPE_FREE_CONVERTERS,
  }) as Record<string, JsonSchema>;

/**
 * Esquemas de todos los DTO registrados. Se regeneran si se pide una clase que aún no estaba (su
 * módulo se importó después de la última generación).
 */
const schemasIncluding = (name: string): Record<string, JsonSchema> => {
  if (!(name in generatedSchemas)) {
    generatedSchemas = generateSchemas();
  }
  return generatedSchemas;
};

/**
 * La librería agrupa los metadatos por `Clase.name`. Si dos clases distintas se llaman igual, el
 * esquema mezcla las propiedades de ambas: se compara con las propiedades que declara ESTA clase.
 */
const assertSchemaMatchesClass = (dto: DtoClass, schema: JsonSchema): void => {
  const declared = new Set(
    getMetadataStorage()
      .getTargetValidationMetadatas(dto as unknown as new () => object, "", true, false)
      .map((metadata) => metadata.propertyName),
  );
  const properties = Object.keys((schema.properties as Record<string, unknown> | undefined) ?? {});
  const foreign = properties.filter((property) => !declared.has(property));
  if (foreign.length > 0) {
    throw new Error(
      `OpenAPI: el esquema de ${dto.name} trae propiedades que la clase no declara (${foreign.join(", ")}): hay otro DTO con el mismo nombre de clase.`,
    );
  }
};

/** Cierra un objeto con propiedades (`additionalProperties: false`, B-2). */
const closeObject = (schema: JsonSchema): JsonSchema =>
  schema.type === "object" && schema.properties !== undefined
    ? { ...schema, additionalProperties: false }
    : schema;

/**
 * Sustituye cada `$ref` a `#/definitions/<Clase>` por el esquema de esa clase (sin ciclos) y cierra
 * los objetos (`additionalProperties: false`, B-2): las entradas, porque `validateDto` rechaza campos
 * no declarados (`forbidNonWhitelisted`); las salidas, porque el DTO es el contrato completo. Es solo
 * documentación: con el serializador de Fastify desactivado no recorta nada (regresión 4b del test).
 */
const inlineRefs = (
  node: unknown,
  all: Record<string, JsonSchema>,
  visiting: readonly string[],
): unknown => {
  if (Array.isArray(node)) {
    return node.map((item) => inlineRefs(item, all, visiting));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const { $ref, ...rest } = node as JsonSchema;
  const resolvedRest = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [key, inlineRefs(value, all, visiting)]),
  );
  if ($ref === undefined) {
    return closeObject(resolvedRest);
  }
  const name =
    typeof $ref === "string" && $ref.startsWith(DEFINITIONS_REF_PREFIX)
      ? $ref.slice(DEFINITIONS_REF_PREFIX.length)
      : null;
  const target = name === null ? undefined : all[name];
  if (name === null || target === undefined) {
    throw new Error(`OpenAPI: referencia sin DTO registrado: ${String($ref)}.`);
  }
  if (visiting.includes(name)) {
    throw new Error(`OpenAPI: DTO recursivo no soportado: ${[...visiting, name].join(" → ")}.`);
  }
  return closeObject({
    ...(inlineRefs(target, all, [...visiting, name]) as JsonSchema),
    ...resolvedRest,
  });
};

/** JSON Schema (con los anidados resueltos) generado de una clase DTO. Lanza si no tiene metadatos. */
export const dtoSchema = (dto: DtoClass): JsonSchema => {
  const all = schemasIncluding(dto.name);
  const schema = all[dto.name];
  if (schema === undefined) {
    throw new Error(`OpenAPI: la clase ${dto.name} no tiene decoradores de class-validator.`);
  }
  assertSchemaMatchesClass(dto, schema);
  return inlineRefs(schema, all, [dto.name]) as JsonSchema;
};

type MetaKind = "none" | "total" | "page";

const META_SCHEMAS: Readonly<Record<Exclude<MetaKind, "none">, JsonSchema>> = {
  total: {
    type: "object",
    required: ["total"],
    additionalProperties: false,
    properties: { total: { type: "integer", minimum: 0 } },
  },
  page: {
    type: "object",
    required: ["page", "pageSize", "total", "totalPages"],
    additionalProperties: false,
    properties: {
      page: { type: "integer", minimum: 1 },
      pageSize: { type: "integer", minimum: 1, maximum: 100 },
      total: { type: "integer", minimum: 0 },
      totalPages: { type: "integer", minimum: 0 },
    },
  },
};

const successEnvelope = (
  data: JsonSchema,
  description: string,
  meta: MetaKind = "none",
  status = 200,
): JsonSchema => ({
  description,
  type: "object",
  required: ["success", "statusCode", "message", "data", ...(meta === "none" ? [] : ["meta"])],
  additionalProperties: false,
  properties: {
    success: { type: "boolean", enum: [true] },
    statusCode: { type: "integer", enum: [status] },
    message: { type: "string" },
    data,
    ...(meta === "none" ? {} : { meta: META_SCHEMAS[meta] }),
  },
});

/** Esquema de una lista cuyos ítems son de alguna de las clases dadas. */
const listSchema = (items: readonly [DtoClass, ...DtoClass[]]): JsonSchema => ({
  type: "array",
  items: items.length === 1 ? dtoSchema(items[0]) : { anyOf: items.map(dtoSchema) },
});

const errorEnvelope = (statusCode: number, keys: readonly ErrorKey[]): JsonSchema => ({
  description: keys.map((key) => `${ERRORS[key].code}: ${ERRORS[key].message}`).join(" | "),
  type: "object",
  required: ["success", "statusCode", "code", "message", "data", "errors"],
  additionalProperties: false,
  properties: {
    success: { type: "boolean", enum: [false] },
    statusCode: { type: "integer", enum: [statusCode] },
    code: { type: "string", enum: keys.map((key) => ERRORS[key].code) },
    message: { type: "string" },
    data: { type: "null" },
    errors: {
      type: "array",
      items: {
        type: "object",
        required: ["field", "issue"],
        additionalProperties: false,
        properties: { field: { type: "string" }, issue: { type: "string" } },
      },
    },
  },
});

export type DocumentedRouteSchema = FastifySchema & Record<string, unknown>;

/** Lo que lanza `authenticate` (y por tanto toda guarda de sesión): 401, 403 y 503 de identity. */
const SESSION_ERRORS: readonly ErrorKey[] = ["UNAUTHORIZED", "FORBIDDEN", "IDENTITY_UNAVAILABLE"];

/** Lo que añade leer un cuerpo JSON (parser de Fastify, `bodyLimit`, tipo de contenido). */
const BODY_ERRORS: readonly ErrorKey[] = [
  "MALFORMED_REQUEST",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
];

/** Lo que cualquier ruta puede devolver: el limitador global y el error interno. */
const ALWAYS_POSSIBLE_ERRORS: readonly ErrorKey[] = ["RATE_LIMIT_EXCEEDED", "INTERNAL"];

const hasValidatedInputs = (docs: RouteDocs): boolean =>
  docs.unvalidatedInputs !== true &&
  (docs.params !== undefined ||
    docs.querystring !== undefined ||
    docs.body !== undefined ||
    docs.headers !== undefined);

/**
 * Errores de la ruta: los DERIVADOS del acceso y de las entradas más los propios (R8.2, R8.8, R8.9).
 *  - Sesión (todo lo que no es `public`): 401, 403 y 503. También en las `authenticated` (R8.8):
 *    `authenticate` traslada como `FORBIDDEN` (`SSVCOM0003`) el 403 de identity en `/sessions/verify`
 *    (`identity-client.ts`, «401 / 403 con otro code → se traslada el rechazo»).
 *  - 422 (`VALIDATION_FAILED`) si valida `params`/`querystring`/`body`/`headers` (salvo
 *    `unvalidatedInputs`); 400/413/415 si lee un cuerpo JSON.
 *  - 429 y 500 siempre.
 * Orden: acceso, entradas, propios y siempre posibles (el `enum` de cada status sigue ese orden).
 */
const derivedErrors = (docs: RouteDocs): readonly ErrorKey[] => {
  const own = docs.errors ?? [];
  const isPublic = docs.permission === PUBLIC_PERMISSION;
  if (isPublic && SESSION_ERRORS.some((key) => own.includes(key))) {
    throw new Error(`OpenAPI: ${docs.operationId} es public y declara errores de sesión.`);
  }
  if (docs.unvalidatedInputs === true && own.includes("VALIDATION_FAILED")) {
    throw new Error(`OpenAPI: ${docs.operationId} no valida sus entradas y declara 422.`);
  }
  if (docs.internal === true && !isPublic) {
    throw new Error(`OpenAPI: ${docs.operationId}: internal solo con x-permission public.`);
  }
  return [
    ...new Set<ErrorKey>([
      ...(isPublic ? [] : SESSION_ERRORS),
      ...(hasValidatedInputs(docs) ? (["VALIDATION_FAILED"] as const) : []),
      ...(docs.body === undefined ? [] : BODY_ERRORS),
      ...own,
      ...ALWAYS_POSSIBLE_ERRORS,
    ]),
  ];
};

export const routeSchema = (docs: RouteDocs): DocumentedRouteSchema => {
  const byStatus = new Map<number, ErrorKey[]>();
  for (const key of derivedErrors(docs)) {
    const status = ERRORS[key].statusCode;
    byStatus.set(status, [...(byStatus.get(status) ?? []), key]);
  }
  const response: Record<string, JsonSchema> = {};
  if (docs.response.data !== undefined && docs.response.list !== undefined) {
    throw new Error(`OpenAPI: ${docs.operationId} declara a la vez data y list.`);
  }
  const okStatus = docs.response.status ?? 200;
  if (docs.response.paginated === true && docs.response.list === undefined) {
    throw new Error(`OpenAPI: ${docs.operationId} declara paginated sin list.`);
  }
  if (docs.response.data !== undefined) {
    response[String(okStatus)] = successEnvelope(
      dtoSchema(docs.response.data),
      docs.response.description,
      "none",
      okStatus,
    );
  } else if (docs.response.list !== undefined) {
    response[String(okStatus)] = successEnvelope(
      listSchema(docs.response.list),
      docs.response.description,
      docs.response.paginated === true ? "page" : "total",
      okStatus,
    );
  } else {
    response[String(okStatus)] = {
      description: docs.response.description,
      ...(docs.response.raw ?? {}),
    };
  }
  for (const [status, keys] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
    response[String(status)] = errorEnvelope(status, keys);
  }

  if (docs.body !== undefined && docs.rawBody !== undefined) {
    throw new Error(`OpenAPI: ${docs.operationId} declara a la vez body y rawBody.`);
  }

  const isPublic = docs.permission === PUBLIC_PERMISSION;
  return {
    operationId: docs.operationId,
    summary: docs.summary,
    ...(docs.description === undefined ? {} : { description: docs.description }),
    tags: [...docs.tags],
    security: isPublic ? [] : [{ [BEARER_SECURITY_SCHEME]: [] }],
    [X_PERMISSION]: docs.permission,
    ...(docs.internal === true ? { [X_INTERNAL]: true } : {}),
    ...(docs.body === undefined ? {} : { body: dtoSchema(docs.body) }),
    ...(docs.rawBody === undefined
      ? {}
      : {
          body: { type: "string", format: "binary" },
          consumes: [...docs.rawBody.contentTypes],
        }),
    ...(docs.querystring === undefined ? {} : { querystring: dtoSchema(docs.querystring) }),
    ...(docs.params === undefined ? {} : { params: dtoSchema(docs.params) }),
    ...(docs.headers === undefined ? {} : { headers: dtoSchema(docs.headers) }),
    response,
  };
};
