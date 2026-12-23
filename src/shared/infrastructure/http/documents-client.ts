/**
 * Cliente saliente de confianza hacia `documents`. Implementa `IDocumentsClient` (GAP-012 y Lote 4.5A,
 * contrato `docs/audit/design/lote-4.5a-contratos.md` §4 y §6).
 *
 *   GET  {DOCUMENTS_INTERNAL_URL}/api/v1/documents/internal/:documentId/content              (lectura)
 *   GET  {DOCUMENTS_INTERNAL_URL}/api/v1/documents/internal/employees/:employeeId/documents   (lectura)
 *   GET  {DOCUMENTS_INTERNAL_URL}/api/v1/documents/internal/upload-policy?purpose=            (lectura)
 *   POST {DOCUMENTS_INTERNAL_URL}/api/v1/documents/internal/evidence                          (ESCRITURA)
 *   POST {DOCUMENTS_INTERNAL_URL}/api/v1/documents/internal/evidence/verify                   (ESCRITURA)
 *
 * Entregas de distribuciones (Lote 8.3B, D-8.3-9, brief común § 6.7), bajo
 * `/internal/employees/:employeeId/deliveries`:
 *   GET  …/deliveries?page=          (lectura)      POST …/deliveries/:id/open         (ESCRITURA)
 *   GET  …/deliveries/:id/content    (lectura)      POST …/deliveries/:id/acknowledge  (ESCRITURA)
 * La clave de escritura se usa SOLO en `open` y `acknowledge` (documents los acepta solo con ella).
 * Ambas son idempotentes en documents, por eso se reintentan ante fallo transitorio como las lecturas.
 * Título, mensaje y nombre de fichero de una entrega NUNCA se registran.
 *
 * Firma electrónica (Lote 8.4A, brief común § 2.3), bajo `/internal/signatures`:
 *   GET  …/signatures?scope&cursor        (lectura)      POST …/signatures/:id/open      (ESCRITURA)
 *   GET  …/signatures/:id                 (lectura)      POST …/signatures/:id/step-up   (ESCRITURA)
 *   GET  …/signatures/:id/content         (lectura)      POST …/signatures/:id/sign      (ESCRITURA)
 *   GET  …/signatures/:id/final/content   (lectura)      POST …/signatures/:id/approve   (ESCRITURA)
 *                                                        POST …/signatures/:id/decline   (ESCRITURA)
 * Cabeceras: `x-employee-id` (perfil de people), `x-user-id` (sesión verificada) y, si son válidas,
 * `x-client-ip` / `x-client-ua` (C-8). Los rechazos previstos de cada ruta se propagan con su MISMO
 * código `DOCSIG…` y status (§ 2.6); cualquier otro → 503. `open` se reintenta (idempotente);
 * `step-up`, `sign`, `approve` y `decline` van en UN solo intento. Título, mensaje, nombre tecleado,
 * comentario y código OTP NUNCA se registran.
 *
 * Cabeceras: `x-service-name: self-service`, `x-internal-api-key` (clave de lectura o de escritura,
 * C7), `x-tenant-id` (tenant del principal) y, donde la ruta lo exige, `x-employee-id` (empleado
 * resuelto en servidor, nunca del cliente). NO reenvía el token del usuario.
 *
 * - Las lecturas reintentan ante fallo transitorio (502/503/504/red; MD-11) ANTES de recibir el cuerpo.
 * - La descarga de contenido (A7, MD-4, guardian C-1…C-5) usa un `AbortController` POR INTENTO y su
 *   propio plazo de cabeceras (`contentLimits.headersTimeoutMs`); un timeout de cabeceras NO se
 *   reintenta (solo 502/503/504 o error de conexión sin respuesta). El controlador del intento ganador sigue
 *   vivo durante el cuerpo, vigilado por `IdleTimeoutStream` (inactividad de documents sin contar la
 *   contrapresión del navegador, y techo total que sí la cuenta); el cierre de la vigilancia, por
 *   plazo, error, corte del navegador o final normal, aborta ese controlador (socket hacia documents
 *   liberado).
 * - La subida de evidencia es UN SOLO intento y sin `withTransientRetry` (C7): el stream del usuario no
 *   se puede repetir. Su plazo (`uploadTimeoutMs`) cubre el envío completo del cuerpo. Un contador corta
 *   el reenvío al superar el techo técnico de 25 MB (el límite del tenant lo aplica documents).
 * - El contenido se devuelve como stream (`Readable.fromWeb` + vigilancia), sin bufferizar.
 *
 * La clave NUNCA se escribe en logs ni errores.
 */
import { Readable, Transform, type TransformCallback } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

import {
  DOCUMENT_FILE_TYPES,
  EMPLOYEE_DOCUMENT_KINDS,
  EVIDENCE_TECHNICAL_MAX_BYTES,
  EVIDENCE_TECHNICAL_MAX_MB,
  FORWARDED_DOWNLOAD_HEADERS,
  type AllowedFileType,
  type ContentErrorKeys,
  type ContentOptions,
  type DocumentContentStream,
  type DocumentFileType,
  type DocumentsCaller,
  type DeliveryState,
  type DocumentsPageMeta,
  type EmployeeDeliveriesPage,
  type EmployeeDeliveriesQuery,
  type EmployeeDelivery,
  type EmployeeDocument,
  type EmployeeDocumentKind,
  type EmployeeDocumentsPage,
  type EmployeeDocumentsQuery,
  type EvidenceUpload,
  type EvidenceVerification,
  type IDocumentsClient,
  type ApproveInput,
  type DeclineInput,
  type MySignature,
  type MySignaturesPage,
  type MySignaturesQuery,
  OPENED_DELIVERY_STATUSES,
  SIGNATURE_DECLINE_REASONS,
  SIGNATURE_REQUEST_STATUSES,
  SIGNATURE_ROUTINGS,
  SIGNATURE_SIGNER_ROLES,
  SIGNATURE_SIGNER_STATUSES,
  type SignatureCaller,
  type SignatureContentVariant,
  type SignatureDeclineReason,
  type SignatureRequestStatus,
  type SignatureRouting,
  type SignatureSignerRole,
  type SignatureSignerStatus,
  type SignInput,
  STEP_UP_METHODS,
  type StepUpChallenge,
  type StepUpMethod,
  type OpenedDeliveryStatus,
  type UploadedEvidence,
  type UploadPolicy,
  type UploadPurpose,
  VISIBLE_DELIVERY_STATUSES,
  type VisibleDeliveryStatus,
} from "../../../modules/self-portal/application/ports/documents-client.port";
import { fail, type AppError } from "../../errors/app-error";
import type { ErrorKey } from "../../errors/error-catalog";
import { childLogger } from "../../logger/logger";
import { rootLogger } from "../services/winston-logger";
import {
  type DocumentStreamAbortObserver,
  type IdleTimeoutStream,
  type StreamTimeoutLimits,
  watchDownloadBody,
} from "./idle-timeout-stream";
import {
  fetchOnce,
  fetchStream,
  isRetryableStatus,
  safeJson,
  UpstreamError,
  withTransientRetry,
} from "./internal-http";
import { rateLimitExceededError } from "./middlewares/rate-limit/ip-rate-limit";
import {
  arrayOf,
  booleanOf,
  broken,
  ContractViolation,
  instantOf,
  type MappedError,
  nonNegativeIntegerOf,
  nullableInstantOf,
  nullableStringOf,
  objectOf,
  oneOf,
  sanitizeDetails,
  stringOf,
  uuidOf,
  type Json,
} from "./time-internal-http";

const log = childLogger("documents-client");
/** Slug con que documents identifica a este llamador en su mapa per-caller de claves. */
const SERVICE_SLUG = "self-service";
const INTERNAL_PREFIX = "/api/v1/documents/internal";

const KIND_VALUES: ReadonlySet<string> = new Set(EMPLOYEE_DOCUMENT_KINDS);
const VISIBLE_DELIVERY_STATUS_VALUES: ReadonlySet<string> = new Set(VISIBLE_DELIVERY_STATUSES);
const OPENED_DELIVERY_STATUS_VALUES: ReadonlySet<string> = new Set(OPENED_DELIVERY_STATUSES);
const FILE_TYPE_VALUES: ReadonlySet<string> = new Set(DOCUMENT_FILE_TYPES);
/** `Retry-After` por defecto (s) si documents responde 429 sin cabecera legible. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

const SIGNATURE_ROLE_VALUES: ReadonlySet<string> = new Set(SIGNATURE_SIGNER_ROLES);
const SIGNATURE_SIGNER_STATUS_VALUES: ReadonlySet<string> = new Set(SIGNATURE_SIGNER_STATUSES);
const SIGNATURE_REQUEST_STATUS_VALUES: ReadonlySet<string> = new Set(SIGNATURE_REQUEST_STATUSES);
const SIGNATURE_ROUTING_VALUES: ReadonlySet<string> = new Set(SIGNATURE_ROUTINGS);
const SIGNATURE_DECLINE_REASON_VALUES: ReadonlySet<string> = new Set(SIGNATURE_DECLINE_REASONS);
const STEP_UP_METHOD_VALUES: ReadonlySet<string> = new Set(STEP_UP_METHODS);
/** Cursor opaco de la bandeja de firma (base64url, acotado). */
export const SIGNATURE_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
/** Techo del título de una solicitud de firma (brief común § 2.4: 1–160). */
const SIGNATURE_TITLE_MAX = 160;
/** Techo del mensaje de una solicitud de firma (brief común § 2.4: ≤ 1000). */
const SIGNATURE_MESSAGE_MAX = 1000;
/** Turno máximo de un firmante (brief común § 1: ≤ 20; los CC llevan 0). */
const SIGNATURE_MAX_ROUTING_ORDER = 20;

// ───────────────────────────── Errores de firma propagados (§ 2.6) ─────────────────────────────

const docsig = (status: number, key: ErrorKey, propagateDetails = false): MappedError => ({
  status,
  key,
  propagateDetails,
});

/** Firmante ajeno, inexistente o de otro usuario: 404 sin distinguir (§ 2.3, propiedad). */
const SIGNATURE_NOT_FOUND_ERRORS: Readonly<Record<string, MappedError>> = {
  DOCSIG0004: docsig(404, "SIGNATURE_NOT_FOUND"),
};

/** Estado de la solicitud y del firmante en una acción del portal. */
const SIGNATURE_STATE_ERRORS: Readonly<Record<string, MappedError>> = {
  ...SIGNATURE_NOT_FOUND_ERRORS,
  DOCSIG0007: docsig(409, "SIGNATURE_REQUEST_NOT_ACTIVE"),
  DOCSIG0008: docsig(409, "SIGNATURE_REQUEST_EXPIRED"),
  DOCSIG0009: docsig(409, "SIGNATURE_NOT_YOUR_TURN"),
  DOCSIG0011: docsig(423, "SIGNATURE_SIGNER_LOCKED"),
};

/**
 * Rechazos de documents previstos en cada ruta de firma del portal: código `DOCSIG…` → (status exacto,
 * clave del catálogo con el MISMO código). Un código fuera de la tabla, o con otro status, es un
 * contrato roto (503). Los `errors` de documents solo se propagan (saneados) en el step-up inválido
 * (`attempts_left`) y bloqueado (`locked_until`).
 */
export const SIGNATURE_ERRORS = {
  read: SIGNATURE_NOT_FOUND_ERRORS,
  content: {
    ...SIGNATURE_NOT_FOUND_ERRORS,
    DOCSIG0012: docsig(409, "SIGNATURE_NOT_OPENED"),
  },
  final: {
    ...SIGNATURE_NOT_FOUND_ERRORS,
    DOCSIG0007: docsig(409, "SIGNATURE_REQUEST_NOT_ACTIVE"),
  },
  open: SIGNATURE_STATE_ERRORS,
  stepUp: {
    ...SIGNATURE_STATE_ERRORS,
    DOCSIG0010: docsig(429, "SIGNATURE_STEP_UP_LIMIT"),
    DOCSIG0012: docsig(409, "SIGNATURE_NOT_OPENED"),
    DOCSIG0016: docsig(503, "SIGNATURE_STEP_UP_UNAVAILABLE"),
    DOCSIG0018: docsig(423, "SIGNATURE_STEP_UP_LOCKED", true),
  },
  act: {
    ...SIGNATURE_STATE_ERRORS,
    DOCSIG0012: docsig(409, "SIGNATURE_NOT_OPENED"),
    DOCSIG0014: docsig(409, "SIGNATURE_DOCUMENT_INTEGRITY"),
    DOCSIG0016: docsig(503, "SIGNATURE_STEP_UP_UNAVAILABLE"),
    DOCSIG0017: docsig(422, "SIGNATURE_STEP_UP_INVALID", true),
    DOCSIG0018: docsig(423, "SIGNATURE_STEP_UP_LOCKED", true),
  },
  decline: SIGNATURE_STATE_ERRORS,
} as const satisfies Readonly<Record<string, Readonly<Record<string, MappedError>>>>;

/** Claves del catálogo de una tabla (para documentar los errores de la ruta en el OpenAPI). */
export const signatureErrorKeys = (
  table: Readonly<Record<string, MappedError>>,
): readonly ErrorKey[] => [...new Set(Object.values(table).map((mapped) => mapped.key))];

/** Traduce un rechazo de documents por (código, status) exactos; `undefined` si no está previsto. */
const mapCodedRejection = (
  table: Readonly<Record<string, MappedError>>,
  status: number,
  body: Json | null,
): AppError | undefined => {
  const code = typeof body?.code === "string" ? body.code : undefined;
  const mapped = code === undefined ? undefined : table[code];
  if (mapped === undefined || mapped.status !== status) {
    return undefined;
  }
  return fail(mapped.key, mapped.propagateDetails ? sanitizeDetails(body?.errors) : []);
};

/** Libera el socket de una respuesta que no se va a consumir. */
const discardBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch (error) {
    // La respuesta ya se descarta: solo queda constancia en debug.
    log.debug("No se pudo cancelar el cuerpo de una respuesta descartada.", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
};

const parseContentLength = (raw: string | null): number | null => {
  if (raw === null || !/^[0-9]+$/.test(raw.trim())) {
    return null;
  }
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? value : null;
};

/** Campos de `errors[]` con los que documents atribuye un 429 de `/internal/evidence` al empleado (BJ-326). */
const EMPLOYEE_EVIDENCE_LIMIT_FIELDS: ReadonlySet<string> = new Set(["evidence", "upload"]);

/**
 * BJ-326: `true` solo si el 429 de `/internal/evidence` es la cuota de evidencias del empleado o su subida en
 * vuelo: `code === "DOCCOM0007"` y algún `errors[].field` ∈ {`evidence`, `upload`}. Defensivo: cualquier otra
 * forma (null, no objeto, sin `errors`, `errors` no array, entradas no objeto) → `false`.
 */
export const isEmployeeEvidenceLimit = (body: unknown): boolean => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }
  const { code, errors } = body as { readonly code?: unknown; readonly errors?: unknown };
  if (code !== "DOCCOM0007" || !Array.isArray(errors)) {
    return false;
  }
  return errors.some((entry: unknown) => {
    if (entry === null || typeof entry !== "object") {
      return false;
    }
    const field = (entry as { readonly field?: unknown }).field;
    return typeof field === "string" && EMPLOYEE_EVIDENCE_LIMIT_FIELDS.has(field);
  });
};

const parseRetryAfterSeconds = (raw: string | null): number => {
  const seconds = parseContentLength(raw);
  return seconds !== null && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
};

// ───────────────────────────── Validación estricta del contrato ─────────────────────────────

const parsePageMeta = (envelope: Json): DocumentsPageMeta => {
  const meta = objectOf(envelope.meta, "meta");
  const page = nonNegativeIntegerOf(meta.page, "meta.page");
  const pageSize = nonNegativeIntegerOf(meta.pageSize, "meta.pageSize");
  return {
    page: page >= 1 ? page : broken("meta.page"),
    pageSize: pageSize >= 1 ? pageSize : broken("meta.pageSize"),
    total: nonNegativeIntegerOf(meta.total, "meta.total"),
    totalPages: nonNegativeIntegerOf(meta.totalPages, "meta.totalPages"),
  };
};

/** Ítem de la bóveda: SOLO los campos del DTO mínimo (§4); cualquier extra se descarta. */
export const parseEmployeeDocument = (raw: unknown, field: string): EmployeeDocument => {
  const d = objectOf(raw, field);
  const contentType = stringOf(d.contentType, `${field}.contentType`);
  return {
    id: uuidOf(d.id, `${field}.id`),
    kind: oneOf(d.kind, KIND_VALUES, `${field}.kind`) as EmployeeDocumentKind,
    originalFilename: nullableStringOf(d.originalFilename ?? null, `${field}.originalFilename`),
    contentType: contentType.length > 0 ? contentType : broken(`${field}.contentType`),
    sizeBytes: nonNegativeIntegerOf(d.sizeBytes, `${field}.sizeBytes`),
    createdAt: instantOf(d.createdAt, `${field}.createdAt`),
    sourceService: nullableStringOf(d.sourceService ?? null, `${field}.sourceService`),
  };
};

const fileTypeOf = (value: unknown, field: string): DocumentFileType =>
  oneOf(value, FILE_TYPE_VALUES, field) as DocumentFileType;

export const parseUploadPolicy = (raw: unknown): UploadPolicy => {
  const p = objectOf(raw, "data");
  const maxSizeMb = nonNegativeIntegerOf(p.maxSizeMb, "maxSizeMb");
  const technicalMaxSizeMb = nonNegativeIntegerOf(p.technicalMaxSizeMb, "technicalMaxSizeMb");
  const allowedTypes = arrayOf(p.allowedTypes, "allowedTypes").map(
    (rawType, index): AllowedFileType => {
      const where = `allowedTypes[${String(index)}]`;
      const t = objectOf(rawType, where);
      const mime = stringOf(t.mime, `${where}.mime`);
      return {
        type: fileTypeOf(t.type, `${where}.type`),
        mime: mime.length > 0 ? mime : broken(`${where}.mime`),
        extensions: arrayOf(t.extensions, `${where}.extensions`).map((ext, i) =>
          stringOf(ext, `${where}.extensions[${String(i)}]`),
        ),
      };
    },
  );
  return {
    maxSizeMb: maxSizeMb >= 1 ? maxSizeMb : broken("maxSizeMb"),
    technicalMaxSizeMb: technicalMaxSizeMb >= 1 ? technicalMaxSizeMb : broken("technicalMaxSizeMb"),
    allowedTypes: allowedTypes.length > 0 ? allowedTypes : broken("allowedTypes"),
  };
};

export const parseUploadedEvidence = (raw: unknown): UploadedEvidence => {
  const d = objectOf(raw, "data");
  return {
    documentId: uuidOf(d.documentId, "documentId"),
    sizeBytes: nonNegativeIntegerOf(d.sizeBytes, "sizeBytes"),
    detectedType: fileTypeOf(d.detectedType, "detectedType"),
  };
};

/** `valid ∪ invalid` debe ser EXACTAMENTE el conjunto pedido, sin solapes: si no, contrato roto. */
export const parseVerification = (
  raw: unknown,
  requested: readonly string[],
): EvidenceVerification => {
  const d = objectOf(raw, "data");
  const valid = arrayOf(d.valid, "valid").map((id, i) => uuidOf(id, `valid[${String(i)}]`));
  const invalid = arrayOf(d.invalid, "invalid").map((id, i) => uuidOf(id, `invalid[${String(i)}]`));
  const wanted = new Set(requested.map((id) => id.toLowerCase()));
  const seen = new Set<string>();
  for (const id of [...valid, ...invalid]) {
    if (!wanted.has(id) || seen.has(id)) {
      broken("valid/invalid");
    }
    seen.add(id);
  }
  return seen.size === wanted.size ? { valid, invalid } : broken("valid/invalid");
};

/**
 * Entrega visible del empleado (§ 6.7): SOLO los campos del contrato; cualquier extra se descarta.
 * `fileName` es opcional en el contrato (ausente → `null`).
 */
export const parseEmployeeDelivery = (raw: unknown, field: string): EmployeeDelivery => {
  const d = objectOf(raw, field);
  const title = stringOf(d.title, `${field}.title`);
  return {
    id: uuidOf(d.id, `${field}.id`),
    distributionId: uuidOf(d.distributionId, `${field}.distributionId`),
    title: title.length > 0 ? title : broken(`${field}.title`),
    message: nullableStringOf(d.message ?? null, `${field}.message`),
    requiresAcknowledgment: booleanOf(d.requiresAcknowledgment, `${field}.requiresAcknowledgment`),
    status: oneOf(
      d.status,
      VISIBLE_DELIVERY_STATUS_VALUES,
      `${field}.status`,
    ) as VisibleDeliveryStatus,
    deliveredAt: nullableInstantOf(d.deliveredAt ?? null, `${field}.deliveredAt`),
    readAt: nullableInstantOf(d.readAt ?? null, `${field}.readAt`),
    acknowledgedAt: nullableInstantOf(d.acknowledgedAt ?? null, `${field}.acknowledgedAt`),
    hasDocument: booleanOf(d.hasDocument, `${field}.hasDocument`),
    fileName: nullableStringOf(d.fileName ?? null, `${field}.fileName`),
  };
};

/**
 * Estado tras `open` / `acknowledge` (§ 6.7, «devuelve el estado»). Se exige lo que el BFF devuelve:
 * `status` ya abierto y `readAt`; `id`, si viaja, debe ser la entrega pedida. `expected` = estado
 * mínimo que la operación garantiza (`ACKNOWLEDGED` tras el acuse, con `acknowledgedAt`).
 */
export const parseDeliveryState = (
  raw: unknown,
  deliveryId: string,
  expected: OpenedDeliveryStatus,
): DeliveryState => {
  const d = objectOf(raw, "data");
  if (d.id !== undefined && uuidOf(d.id, "id") !== deliveryId.toLowerCase()) {
    broken("id");
  }
  const status = oneOf(d.status, OPENED_DELIVERY_STATUS_VALUES, "status") as OpenedDeliveryStatus;
  const acknowledgedAt = nullableInstantOf(d.acknowledgedAt ?? null, "acknowledgedAt");
  if (expected === "ACKNOWLEDGED" && (status !== "ACKNOWLEDGED" || acknowledgedAt === null)) {
    broken("status");
  }
  if (status === "ACKNOWLEDGED" && acknowledgedAt === null) {
    broken("acknowledgedAt");
  }
  return {
    id: deliveryId.toLowerCase(),
    status,
    readAt: instantOf(d.readAt, "readAt"),
    acknowledgedAt,
  };
};

const boundedText = (value: unknown, field: string, min: number, max: number): string => {
  const text = stringOf(value, field);
  return text.length >= min && text.length <= max ? text : broken(field);
};

/**
 * Vista del firmante (§ 2.3, bandeja/detalle/resultado de acción): SOLO estos campos; cualquier extra
 * (hashes, IP, UA, nombre tecleado…) se descarta. `expected` = firmante pedido (detalle y acciones).
 */
export const parseMySignature = (raw: unknown, field: string, expected?: string): MySignature => {
  const d = objectOf(raw, field);
  const signerId = uuidOf(d.signer_id, `${field}.signer_id`);
  if (expected !== undefined && signerId !== expected.toLowerCase()) {
    broken(`${field}.signer_id`);
  }
  const role = oneOf(d.role, SIGNATURE_ROLE_VALUES, `${field}.role`) as SignatureSignerRole;
  const routingOrder = nonNegativeIntegerOf(d.routing_order, `${field}.routing_order`);
  if (routingOrder > SIGNATURE_MAX_ROUTING_ORDER || (role === "CC") !== (routingOrder === 0)) {
    broken(`${field}.routing_order`);
  }
  const message = nullableStringOf(d.message ?? null, `${field}.message`);
  if (message !== null && message.length > SIGNATURE_MESSAGE_MAX) {
    broken(`${field}.message`);
  }
  return {
    signerId,
    requestId: uuidOf(d.request_id, `${field}.request_id`),
    title: boundedText(d.title, `${field}.title`, 1, SIGNATURE_TITLE_MAX),
    message,
    role,
    status: oneOf(
      d.status,
      SIGNATURE_SIGNER_STATUS_VALUES,
      `${field}.status`,
    ) as SignatureSignerStatus,
    requestStatus: oneOf(
      d.request_status,
      SIGNATURE_REQUEST_STATUS_VALUES,
      `${field}.request_status`,
    ) as SignatureRequestStatus,
    routing: oneOf(d.routing, SIGNATURE_ROUTING_VALUES, `${field}.routing`) as SignatureRouting,
    routingOrder,
    expiresAt: instantOf(d.expires_at, `${field}.expires_at`),
    viewedAt: nullableInstantOf(d.viewed_at ?? null, `${field}.viewed_at`),
    actedAt: nullableInstantOf(d.acted_at ?? null, `${field}.acted_at`),
    declineReasonCode:
      d.decline_reason_code === undefined || d.decline_reason_code === null
        ? null
        : (oneOf(
            d.decline_reason_code,
            SIGNATURE_DECLINE_REASON_VALUES,
            `${field}.decline_reason_code`,
          ) as SignatureDeclineReason),
    createdAt: instantOf(d.created_at, `${field}.created_at`),
    completedAt: nullableInstantOf(d.completed_at ?? null, `${field}.completed_at`),
  };
};

/** Bandeja (`data: { items, next_cursor }`). */
export const parseMySignaturesPage = (raw: unknown): MySignaturesPage => {
  const d = objectOf(raw, "data");
  const next = d.next_cursor ?? null;
  return {
    items: arrayOf(d.items, "items").map((item, index) =>
      parseMySignature(item, `items[${String(index)}]`),
    ),
    nextCursor:
      next === null
        ? null
        : typeof next === "string" && SIGNATURE_CURSOR_PATTERN.test(next)
          ? next
          : broken("next_cursor"),
  };
};

export const parseStepUpChallenge = (raw: unknown): StepUpChallenge => {
  const d = objectOf(raw, "data");
  return {
    challengeId: uuidOf(d.challenge_id, "challenge_id"),
    method: oneOf(d.method, STEP_UP_METHOD_VALUES, "method") as StepUpMethod,
    expiresAt: instantOf(d.expires_at, "expires_at"),
  };
};

/** Lo que cada acción garantiza en su respuesta 200 (si no, contrato roto). */
const SIGNATURE_ACTION_OUTCOME: Readonly<
  Record<"open" | "sign" | "approve" | "decline", (signature: MySignature) => boolean>
> = {
  open: (signature) => signature.viewedAt !== null,
  sign: (signature) => signature.status === "SIGNED" && signature.actedAt !== null,
  approve: (signature) => signature.status === "APPROVED" && signature.actedAt !== null,
  decline: (signature) =>
    signature.status === "DECLINED" &&
    signature.actedAt !== null &&
    signature.declineReasonCode !== null,
};

const parseSignatureOutcome = (
  raw: unknown,
  signerId: string,
  action: keyof typeof SIGNATURE_ACTION_OUTCOME,
): MySignature => {
  const signature = parseMySignature(raw, "data", signerId);
  return SIGNATURE_ACTION_OUTCOME[action](signature) ? signature : broken("status");
};

// ───────────────────────────── Contador del techo técnico ─────────────────────────────

/** Deja pasar el stream y lo corta con error al superar `maxBytes` (marca `exceeded`). */
class ByteCeiling extends Transform {
  exceeded = false;
  private seen = 0;

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.seen += chunk.length;
    if (this.seen > this.maxBytes) {
      this.exceeded = true;
      callback(new Error("la evidencia supera el techo técnico de subida."));
      return;
    }
    callback(null, chunk);
  }
}

// ───────────────────────────── Llamadas JSON ─────────────────────────────

interface JsonCall<T> {
  readonly step: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly apiKey: string;
  readonly tenantId: string;
  readonly employeeId?: string;
  readonly body?: unknown;
  readonly parse: (data: unknown, envelope: Json) => T;
  /**
   * Rechazos de negocio de documents que el usuario debe ver (404/409/410 de las entregas): se
   * traducen a su error del catálogo sin log de error. Cualquier otro status → 503.
   */
  readonly statusErrors?: Readonly<Partial<Record<number, ErrorKey>>>;
}

/** Plazos de la descarga de contenido (A7): cabeceras, inactividad del cuerpo y techo total, en ms. */
export interface DocumentContentLimits extends StreamTimeoutLimits {
  readonly headersTimeoutMs: number;
}

/** Código de log de cada corte del cuerpo por plazo (sin cabeceras ni claves). */
const STREAM_TIMEOUT_LOG_CODES = {
  idle: "SELF_DOCUMENT_STREAM_IDLE",
  deadline: "SELF_DOCUMENT_STREAM_DEADLINE",
} as const;

/** Llamada JSON de firma: rechazos por (código, status) exactos; reintento solo si es idempotente. */
interface CodedJsonCall<T> {
  readonly step: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
  readonly successStatus: 200 | 201;
  readonly parse: (data: unknown) => T;
  readonly errors: Readonly<Record<string, MappedError>>;
  /** `false` = UN solo intento (escrituras no idempotentes o que consumen el código). */
  readonly retryTransient: boolean;
}

/** Resultado de un intento: éxito, o un rechazo de documents ya traducido (no se reintenta). */
type CodedAttempt<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "mapped"; readonly error: AppError };

export class DocumentsClient implements IDocumentsClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly readKey: string,
    private readonly uploadKey: string,
    private readonly timeoutMs: number,
    private readonly uploadTimeoutMs: number,
    private readonly contentLimits: DocumentContentLimits,
    private readonly streamAborts: DocumentStreamAbortObserver,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private headers(apiKey: string, tenantId: string, employeeId?: string): Record<string, string> {
    return {
      "x-service-name": SERVICE_SLUG,
      "x-internal-api-key": apiKey,
      "x-tenant-id": tenantId,
      ...(employeeId === undefined ? {} : { "x-employee-id": employeeId }),
    };
  }

  /** Llamada JSON idempotente (lecturas y `verify`): 200 + `data` → valor; cualquier otra cosa → 503. */
  private async callJson<T>(spec: JsonCall<T>): Promise<T> {
    const attempt = async (): Promise<T> => {
      const headers = this.headers(spec.apiKey, spec.tenantId, spec.employeeId);
      if (spec.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const response = await fetchOnce({
        url: spec.url,
        method: spec.method,
        headers,
        body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
        timeoutMs: this.timeoutMs,
      });
      const body = (await safeJson(response)) as Json | null;
      if (response.status !== 200) {
        throw new UpstreamError(
          `${spec.step}: documents respondió ${String(response.status)}.`,
          isRetryableStatus(response.status),
          response.status,
        );
      }
      if (body === null || typeof body !== "object" || !("data" in body)) {
        throw new UpstreamError(`${spec.step}: 200 sin data.`, false, 200);
      }
      try {
        return spec.parse(body.data, body);
      } catch (error) {
        if (error instanceof ContractViolation) {
          throw new UpstreamError(`${spec.step}: contrato roto en ${error.message}.`, false, 200);
        }
        throw error;
      }
    };
    try {
      return await withTransientRetry(rootLogger(), spec.step, attempt);
    } catch (error) {
      const mapped =
        error instanceof UpstreamError && error.status !== undefined
          ? spec.statusErrors?.[error.status]
          : undefined;
      if (mapped !== undefined) {
        throw fail(mapped);
      }
      log.error("documents no pudo atender la llamada interna.", {
        step: spec.step,
        status: error instanceof UpstreamError ? error.status : undefined,
        reason: error instanceof UpstreamError ? error.message : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
  }

  async openContent(
    caller: DocumentsCaller,
    documentId: string,
    errors: ContentErrorKeys,
    options: ContentOptions = {},
  ): Promise<DocumentContentStream> {
    const kindFilter =
      options.kind === undefined ? "" : `?kind=${encodeURIComponent(options.kind)}`;
    return this.streamContent({
      url: `${this.baseUrl}${INTERNAL_PREFIX}/${encodeURIComponent(documentId)}/content${kindFilter}`,
      // C7: documents comprueba que el documento es de ESTE empleado (404 si no).
      headers: this.headers(this.readKey, caller.tenantId, caller.employeeId),
      step: "documents:openContent",
      route: "/internal/:id/content",
      errors,
      logRef: { documentId },
    });
  }

  async openDeliveryContent(
    caller: DocumentsCaller,
    deliveryId: string,
  ): Promise<DocumentContentStream> {
    return this.streamContent({
      url: `${this.deliveryUrl(caller, deliveryId)}/content`,
      // LECTURA (D-8.3-9). El empleado viaja en la ruta (§ 6.7), como en la bóveda.
      headers: this.headers(this.readKey, caller.tenantId),
      step: "documents:openDeliveryContent",
      route: "/internal/employees/:employeeId/deliveries/:id/content",
      errors: {
        notFound: "SELF_DELIVERY_NOT_FOUND",
        pending: "SELF_DELIVERY_NOT_OPENED",
        gone: "SELF_DELIVERY_NOT_FOUND",
      },
      logRef: { deliveryId },
    });
  }

  /**
   * Descarga en stream (A7, MD-4, guardian C-1…C-5) común a documentos y entregas: reintento
   * transitorio ANTES del cuerpo, controlador por intento y vigilancia del cuerpo. `logRef` es el único
   * identificador que llega a los logs (nunca cabeceras, claves, títulos ni nombres).
   */
  private async streamContent(spec: {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly step: string;
    readonly route: string;
    /** Rechazos por status (bóveda, entregas) o por (código, status) exactos (firma, § 2.6). */
    readonly errors: ContentErrorKeys | { readonly coded: Readonly<Record<string, MappedError>> };
    readonly logRef: Readonly<Record<string, string>>;
  }): Promise<DocumentContentStream> {
    const { url, errors } = spec;
    let response: Response;
    // Controlador del intento que obtuvo el 200: sigue vivo durante el cuerpo (C-3).
    let winner: AbortController | null = null;
    // Firma: el rechazo de negocio ya traducido (no se reintenta) y el código recibido, para el log.
    let codedRejection: AppError | undefined;
    try {
      response = await withTransientRetry(rootLogger(), spec.step, async () => {
        // Uno POR INTENTO: abortar el de un intento fallido no afecta al siguiente.
        const controller = new AbortController();
        const candidate = await fetchStream(
          {
            url,
            method: "GET",
            headers: spec.headers,
            timeoutMs: this.contentLimits.headersTimeoutMs,
          },
          controller,
        );
        if (candidate.status === 200) {
          winner = controller;
          return candidate;
        }
        if ("coded" in errors) {
          // El cuerpo de error es un envelope JSON pequeño: se lee para conocer el código DOCSIG.
          const body = (await safeJson(candidate)) as Json | null;
          codedRejection = mapCodedRejection(errors.coded, candidate.status, body);
          if (codedRejection !== undefined) {
            throw new UpstreamError(
              `rechazo de negocio en ${spec.route}.`,
              false,
              candidate.status,
            );
          }
        } else {
          await discardBody(candidate);
        }
        throw new UpstreamError(
          `documents respondió ${String(candidate.status)} en ${spec.route}.`,
          isRetryableStatus(candidate.status),
          candidate.status,
        );
      });
    } catch (error) {
      if (codedRejection !== undefined) {
        throw codedRejection;
      }
      if (error instanceof UpstreamError && !("coded" in errors)) {
        if (error.status === 404) {
          throw fail(errors.notFound);
        }
        if (error.status === 409) {
          throw fail(errors.pending);
        }
        if (error.status === 410 && errors.gone !== undefined) {
          throw fail(errors.gone);
        }
      }
      log.error("documents no pudo entregar el contenido del documento.", {
        status: error instanceof UpstreamError ? error.status : undefined,
        reason: error instanceof UpstreamError ? error.message : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }

    // `withTransientRetry` solo devuelve el 200, que siempre fija `winner`.
    const controller = winner as AbortController | null;
    if (response.body === null || controller === null) {
      controller?.abort();
      log.error("documents respondió 200 sin cuerpo.", { status: 200 });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_DOWNLOAD_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null && value.length > 0) {
        headers[name] = value;
      }
    }
    const stream = this.watchBody(
      Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>),
      controller,
      spec.logRef,
    );
    return {
      stream,
      contentLength: parseContentLength(response.headers.get("content-length")),
      headers,
      discard: () => {
        if (stream.destroyed) {
          return;
        }
        // Sin métrica de cortes: no es el cliente ni un plazo (MD-5 C-8). El llamador registra la causa.
        log.info(
          "El BFF descarta la descarga antes de servirla; se cierra el stream desde documents.",
          {
            code: "SELF_DOCUMENT_STREAM_DISCARDED",
            ...spec.logRef,
            bytesBuffered: stream.bytesForwarded,
          },
        );
        stream.discard();
      },
    };
  }

  /**
   * Vigilancia del cuerpo (C-2, C-4): inactividad y techo total. Al vencer, el stream falla con 503
   * `SSVSLF0002` (si aún no salieron las cabeceras al navegador, Fastify lo responde; si ya salieron,
   * corta la conexión). Log y métrica sin cabeceras ni claves: solo el id (`documentId` o
   * `deliveryId`) y bytes servidos.
   */
  private watchBody(
    body: Readable,
    controller: AbortController,
    logRef: Readonly<Record<string, string>>,
  ): IdleTimeoutStream {
    return watchDownloadBody(body, {
      limits: {
        idleMs: this.contentLimits.idleMs,
        maxDurationMs: this.contentLimits.maxDurationMs,
      },
      controller,
      timeoutError: () => fail("SELF_UPSTREAM_UNAVAILABLE"),
      onAbort: (reason, bytesServed) => {
        this.streamAborts.recordAbort(reason);
        if (reason === "client_closed") {
          log.info("El cliente cortó la descarga; se cierra el stream desde documents.", {
            code: "SELF_DOCUMENT_STREAM_CLIENT_CLOSED",
            ...logRef,
            bytesServed,
          });
          return;
        }
        log.warn("Descarga desde documents cortada por plazo vencido.", {
          code: STREAM_TIMEOUT_LOG_CODES[reason],
          ...logRef,
          bytesServed,
        });
      },
      onUpstreamError: (error, bytesServed) => {
        log.warn("documents cortó la descarga a mitad del cuerpo.", {
          code: "SELF_DOCUMENT_STREAM_UPSTREAM_FAILED",
          ...logRef,
          bytesServed,
          reason: error.message,
        });
      },
    });
  }

  async listEmployeeDocuments(
    caller: DocumentsCaller,
    query: EmployeeDocumentsQuery,
  ): Promise<EmployeeDocumentsPage> {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries({
      kind: query.kind,
      page: query.page,
      pageSize: query.pageSize,
    })) {
      if (value !== undefined) {
        search.set(name, String(value));
      }
    }
    const rendered = search.toString();
    return this.callJson({
      step: "documents:listEmployeeDocuments",
      method: "GET",
      url: `${this.baseUrl}${INTERNAL_PREFIX}/employees/${encodeURIComponent(caller.employeeId)}/documents${rendered.length === 0 ? "" : `?${rendered}`}`,
      apiKey: this.readKey,
      tenantId: caller.tenantId,
      parse: (data, envelope) => ({
        items: arrayOf(data, "data").map((item, index) =>
          parseEmployeeDocument(item, `data[${String(index)}]`),
        ),
        meta: parsePageMeta(envelope),
      }),
    });
  }

  /** `…/internal/employees/:employeeId/deliveries/:deliveryId` (ambos codificados). */
  private deliveryUrl(caller: DocumentsCaller, deliveryId: string): string {
    return `${this.baseUrl}${INTERNAL_PREFIX}/employees/${encodeURIComponent(caller.employeeId)}/deliveries/${encodeURIComponent(deliveryId)}`;
  }

  async listEmployeeDeliveries(
    caller: DocumentsCaller,
    query: EmployeeDeliveriesQuery,
  ): Promise<EmployeeDeliveriesPage> {
    const page = query.page === undefined ? "" : `?page=${encodeURIComponent(String(query.page))}`;
    return this.callJson({
      step: "documents:listEmployeeDeliveries",
      method: "GET",
      url: `${this.baseUrl}${INTERNAL_PREFIX}/employees/${encodeURIComponent(caller.employeeId)}/deliveries${page}`,
      // LECTURA (D-8.3-9).
      apiKey: this.readKey,
      tenantId: caller.tenantId,
      parse: (data, envelope) => ({
        items: arrayOf(data, "data").map((item, index) =>
          parseEmployeeDelivery(item, `data[${String(index)}]`),
        ),
        meta: parsePageMeta(envelope),
      }),
    });
  }

  async openDelivery(caller: DocumentsCaller, deliveryId: string): Promise<DeliveryState> {
    return this.callJson({
      step: "documents:openDelivery",
      method: "POST",
      url: `${this.deliveryUrl(caller, deliveryId)}/open`,
      // ESCRITURA (D-8.3-9): fija `read_at` la primera vez.
      apiKey: this.uploadKey,
      tenantId: caller.tenantId,
      parse: (data) => parseDeliveryState(data, deliveryId, "READ"),
      statusErrors: { 404: "SELF_DELIVERY_NOT_FOUND", 410: "SELF_DELIVERY_NOT_FOUND" },
    });
  }

  async acknowledgeDelivery(caller: DocumentsCaller, deliveryId: string): Promise<DeliveryState> {
    return this.callJson({
      step: "documents:acknowledgeDelivery",
      method: "POST",
      url: `${this.deliveryUrl(caller, deliveryId)}/acknowledge`,
      // ESCRITURA (D-8.3-9): fija `acknowledged_at` la primera vez.
      apiKey: this.uploadKey,
      tenantId: caller.tenantId,
      parse: (data) => parseDeliveryState(data, deliveryId, "ACKNOWLEDGED"),
      statusErrors: {
        404: "SELF_DELIVERY_NOT_FOUND",
        409: "SELF_DELIVERY_ACK_NOT_ALLOWED",
        410: "SELF_DELIVERY_NOT_FOUND",
      },
    });
  }

  // ───────────────────────────── Firma electrónica (Lote 8.4A) ─────────────────────────────

  /** Cabeceras de las rutas de firma: empleado, usuario de la sesión e IP/UA del navegador (C-8). */
  private signatureHeaders(apiKey: string, caller: SignatureCaller): Record<string, string> {
    return {
      ...this.headers(apiKey, caller.tenantId, caller.employeeId),
      "x-user-id": caller.userId,
      ...(caller.clientIp === null ? {} : { "x-client-ip": caller.clientIp }),
      ...(caller.clientUserAgent === null ? {} : { "x-client-ua": caller.clientUserAgent }),
    };
  }

  /** `…/internal/signatures/:signerId` (codificado). */
  private signatureUrl(signerId: string): string {
    return `${this.baseUrl}${INTERNAL_PREFIX}/signatures/${encodeURIComponent(signerId)}`;
  }

  /**
   * Llamada JSON de firma (§ 2.3/§ 2.6): éxito → valor; rechazo previsto → su error con el MISMO código
   * `DOCSIG…`; cualquier otra cosa (caída, 401/403 de clave, código no previsto, contrato roto) → 503.
   * El log solo lleva el paso, el status y el código de documents (nunca cuerpos ni cabeceras).
   */
  private async callCoded<T>(spec: CodedJsonCall<T>): Promise<T> {
    const attempt = async (): Promise<CodedAttempt<T>> => {
      const headers = { ...spec.headers };
      if (spec.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const response = await fetchOnce({
        url: spec.url,
        method: spec.method,
        headers,
        body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
        timeoutMs: this.timeoutMs,
      });
      const body = (await safeJson(response)) as Json | null;
      if (response.status === spec.successStatus) {
        if (body === null || typeof body !== "object" || !("data" in body)) {
          throw new UpstreamError(`${spec.step}: ${String(spec.successStatus)} sin data.`, false);
        }
        try {
          return { kind: "ok", value: spec.parse(body.data) };
        } catch (error) {
          if (error instanceof ContractViolation) {
            throw new UpstreamError(`${spec.step}: contrato roto en ${error.message}.`, false);
          }
          throw error;
        }
      }
      const mapped = mapCodedRejection(spec.errors, response.status, body);
      if (mapped !== undefined) {
        return { kind: "mapped", error: mapped };
      }
      const code = typeof body?.code === "string" ? body.code : undefined;
      throw new UpstreamError(
        `${spec.step}: documents respondió ${String(response.status)}${code === undefined ? "" : ` (${code})`}.`,
        isRetryableStatus(response.status),
        response.status,
      );
    };
    let outcome: CodedAttempt<T>;
    try {
      outcome = spec.retryTransient
        ? await withTransientRetry(rootLogger(), spec.step, attempt)
        : await attempt();
    } catch (error) {
      log.error("documents no pudo atender la llamada de firma.", {
        step: spec.step,
        status: error instanceof UpstreamError ? error.status : undefined,
        reason: error instanceof UpstreamError ? error.message : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    if (outcome.kind === "mapped") {
      throw outcome.error;
    }
    return outcome.value;
  }

  async listMySignatures(
    caller: SignatureCaller,
    query: MySignaturesQuery,
  ): Promise<MySignaturesPage> {
    const search = new URLSearchParams({ scope: query.scope });
    if (query.cursor !== undefined) {
      search.set("cursor", query.cursor);
    }
    return this.callCoded({
      step: "documents:listMySignatures",
      method: "GET",
      url: `${this.baseUrl}${INTERNAL_PREFIX}/signatures?${search.toString()}`,
      headers: this.signatureHeaders(this.readKey, caller),
      successStatus: 200,
      parse: parseMySignaturesPage,
      errors: {},
      retryTransient: true,
    });
  }

  async getMySignature(caller: SignatureCaller, signerId: string): Promise<MySignature> {
    return this.callCoded({
      step: "documents:getMySignature",
      method: "GET",
      url: this.signatureUrl(signerId),
      headers: this.signatureHeaders(this.readKey, caller),
      successStatus: 200,
      parse: (data) => parseMySignature(data, "data", signerId),
      errors: SIGNATURE_ERRORS.read,
      retryTransient: true,
    });
  }

  async openMySignatureContent(
    caller: SignatureCaller,
    signerId: string,
    variant: SignatureContentVariant,
  ): Promise<DocumentContentStream> {
    const suffix = variant === "final" ? "/final/content" : "/content";
    return this.streamContent({
      url: `${this.signatureUrl(signerId)}${suffix}`,
      // LECTURA (§ 2.3): la versión congelada (exige `open` previo) o el PDF sellado (COMPLETED).
      headers: this.signatureHeaders(this.readKey, caller),
      step: variant === "final" ? "documents:openMySignatureFinal" : "documents:openMySignature",
      route: `/internal/signatures/:signerId${suffix}`,
      errors: { coded: variant === "final" ? SIGNATURE_ERRORS.final : SIGNATURE_ERRORS.content },
      logRef: { signerId },
    });
  }

  async openMySignature(caller: SignatureCaller, signerId: string): Promise<MySignature> {
    return this.callCoded({
      step: "documents:openMySignature",
      method: "POST",
      url: `${this.signatureUrl(signerId)}/open`,
      // ESCRITURA; idempotente en documents (solo la primera vez fija `viewed_at`).
      headers: this.signatureHeaders(this.uploadKey, caller),
      successStatus: 200,
      parse: (data) => parseSignatureOutcome(data, signerId, "open"),
      errors: SIGNATURE_ERRORS.open,
      retryTransient: true,
    });
  }

  async startMySignatureStepUp(
    caller: SignatureCaller,
    signerId: string,
  ): Promise<StepUpChallenge> {
    return this.callCoded({
      step: "documents:startMySignatureStepUp",
      method: "POST",
      url: `${this.signatureUrl(signerId)}/step-up`,
      headers: this.signatureHeaders(this.uploadKey, caller),
      successStatus: 201,
      parse: parseStepUpChallenge,
      errors: SIGNATURE_ERRORS.stepUp,
      retryTransient: false,
    });
  }

  async signMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: SignInput,
  ): Promise<MySignature> {
    return this.callCoded({
      step: "documents:signMySignature",
      method: "POST",
      url: `${this.signatureUrl(signerId)}/sign`,
      headers: this.signatureHeaders(this.uploadKey, caller),
      body: { challenge_id: input.challengeId, code: input.code, typed_name: input.typedName },
      successStatus: 200,
      parse: (data) => parseSignatureOutcome(data, signerId, "sign"),
      errors: SIGNATURE_ERRORS.act,
      retryTransient: false,
    });
  }

  async approveMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: ApproveInput,
  ): Promise<MySignature> {
    return this.callCoded({
      step: "documents:approveMySignature",
      method: "POST",
      url: `${this.signatureUrl(signerId)}/approve`,
      headers: this.signatureHeaders(this.uploadKey, caller),
      body: { challenge_id: input.challengeId, code: input.code },
      successStatus: 200,
      parse: (data) => parseSignatureOutcome(data, signerId, "approve"),
      errors: SIGNATURE_ERRORS.act,
      retryTransient: false,
    });
  }

  async declineMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: DeclineInput,
  ): Promise<MySignature> {
    return this.callCoded({
      step: "documents:declineMySignature",
      method: "POST",
      url: `${this.signatureUrl(signerId)}/decline`,
      headers: this.signatureHeaders(this.uploadKey, caller),
      body: {
        reason_code: input.reasonCode,
        ...(input.comment === null ? {} : { comment: input.comment }),
      },
      successStatus: 200,
      parse: (data) => parseSignatureOutcome(data, signerId, "decline"),
      errors: SIGNATURE_ERRORS.decline,
      retryTransient: false,
    });
  }

  async getUploadPolicy(tenantId: string, purpose: UploadPurpose): Promise<UploadPolicy> {
    return this.callJson({
      step: "documents:getUploadPolicy",
      method: "GET",
      url: `${this.baseUrl}${INTERNAL_PREFIX}/upload-policy?purpose=${encodeURIComponent(purpose)}`,
      apiKey: this.readKey,
      tenantId,
      parse: parseUploadPolicy,
    });
  }

  async verifyEvidence(
    caller: DocumentsCaller,
    documentIds: readonly string[],
  ): Promise<EvidenceVerification> {
    return this.callJson({
      step: "documents:verifyEvidence",
      method: "POST",
      url: `${this.baseUrl}${INTERNAL_PREFIX}/evidence/verify`,
      apiKey: this.uploadKey,
      tenantId: caller.tenantId,
      body: { employeeId: caller.employeeId, documentIds: [...documentIds] },
      parse: (data) => parseVerification(data, documentIds),
    });
  }

  async uploadEvidence(caller: DocumentsCaller, upload: EvidenceUpload): Promise<UploadedEvidence> {
    const ceiling = new ByteCeiling(EVIDENCE_TECHNICAL_MAX_BYTES);
    // Un error del stream del usuario (abortó la subida) también corta el reenvío.
    upload.body.on("error", (error) => {
      ceiling.destroy(error);
    });
    upload.body.pipe(ceiling);

    const headers: Record<string, string> = {
      ...this.headers(this.uploadKey, caller.tenantId, caller.employeeId),
      "content-type": upload.contentType,
      "x-file-name": upload.encodedFileName,
    };
    if (upload.contentLength !== null) {
      // documents hace su pre-chequeo de tamaño sin leer el cuerpo (contrato §2.1).
      headers["content-length"] = String(upload.contentLength);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.uploadTimeoutMs);
    let response: Response;
    try {
      // UN solo intento, sin `withTransientRetry` (C7): el stream no se puede repetir.
      response = await fetch(`${this.baseUrl}${INTERNAL_PREFIX}/evidence`, {
        method: "POST",
        headers,
        body: Readable.toWeb(ceiling) as unknown as ReadableStream<Uint8Array>,
        duplex: "half",
        signal: controller.signal,
      } as RequestInit);
    } catch (error) {
      clearTimeout(timer);
      upload.body.unpipe(ceiling);
      ceiling.destroy();
      if (ceiling.exceeded) {
        throw fail("EVIDENCE_TOO_LARGE", [
          { field: "max_size_mb", issue: String(EVIDENCE_TECHNICAL_MAX_MB) },
        ]);
      }
      log.error("documents no pudo recibir la evidencia.", {
        reason: error instanceof Error ? error.message : String(error),
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    clearTimeout(timer);

    const body = (await safeJson(response)) as Json | null;
    if (response.status !== 201) {
      // M-7: documents puede rechazar (p. ej. 413 por su pre-chequeo de Content-Length) con el cuerpo
      // aún en vuelo; undici entrega la respuesta igualmente. Se deja de reenviar y se libera el
      // stream: el rechazo se traduce por su status, nunca como caída.
      upload.body.unpipe(ceiling);
      ceiling.destroy();
    }
    if (response.status === 201) {
      if (body !== null && typeof body === "object" && "data" in body) {
        try {
          return parseUploadedEvidence(body.data);
        } catch (error) {
          if (!(error instanceof ContractViolation)) {
            throw error;
          }
          log.error("documents respondió 201 con el contrato roto.", { field: error.message });
          throw fail("SELF_UPSTREAM_UNAVAILABLE");
        }
      }
      log.error("documents respondió 201 sin data.", { status: 201 });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    throw this.uploadError(response, body);
  }

  /** Traducción de un rechazo de `/internal/evidence` (contrato §6). */
  private uploadError(response: Response, body: Json | null): AppError {
    const mapped: Readonly<Record<number, ErrorKey>> = {
      413: "EVIDENCE_TOO_LARGE",
      415: "EVIDENCE_UNSUPPORTED_TYPE",
      422: "VALIDATION_FAILED",
    };
    const key = mapped[response.status];
    if (key !== undefined) {
      return fail(key, sanitizeDetails(body?.errors));
    }
    if (response.status === 429) {
      // BJ-326 (DEC-92, D-BJOP-3): documents usa `DOCCOM0007` para TODO 429 (limitador global, limitador
      // interno `internal:<ip>` compartido por todo el portal, cuota y subida en vuelo). Solo la cuota de
      // evidencias por empleado (C8, `errors[].field = "evidence"`) y la subida en vuelo del mismo empleado
      // (`field = "upload"`) son del usuario: 429 `SSVCOM0007`. Cualquier otro 429 (cuerpo vacío, no JSON,
      // sin `errors` o con otro `field`) es saturación del servicio: 503 `SSVSLF0002`. Nunca se reintenta
      // (un solo intento, C7).
      if (isEmployeeEvidenceLimit(body)) {
        return rateLimitExceededError(
          parseRetryAfterSeconds(response.headers.get("retry-after")) * 1000,
        );
      }
      log.warn(
        "documents limitó la subida de evidencia por saturación (no por cuota del empleado).",
        {
          status: 429,
        },
      );
      return fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    log.error("documents rechazó la evidencia con un status no previsto.", {
      status: response.status,
      code: typeof body?.code === "string" ? body.code : undefined,
    });
    return fail("SELF_UPSTREAM_UNAVAILABLE");
  }
}
