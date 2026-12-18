/**
 * Puerto saliente de confianza hacia `documents` (clave per-caller dedicada de self_service; NO reenvía
 * el token del usuario). Rutas internas `/api/v1/documents/internal/*` (nunca por Traefik).
 *
 * Dos claves (guardian C7):
 *   - LECTURA (`documentsReadKey`): contenido (`/internal/:id/content`, siempre con `x-employee-id`),
 *     bóveda del empleado (`/internal/employees/:id/documents`) y política de subida
 *     (`/internal/upload-policy`).
 *   - ESCRITURA (`documentsUploadKey`): subida de evidencias (`/internal/evidence`) y su verificación
 *     (`/internal/evidence/verify`).
 *
 * Entregas de distribuciones documentales (Lote 8.3B, D-8.3-9, brief común § 6.7): la lista y el
 * contenido van con la clave de LECTURA; la clave de ESCRITURA se usa SOLO en `open` y `acknowledge`.
 *
 * Firma electrónica (Lote 8.4A, brief común § 2.3): LECTURA para la bandeja, el detalle y las dos
 * descargas; ESCRITURA para `open`, `step-up`, `sign`, `approve` y `decline`.
 *
 * El `employeeId` lo resuelve SIEMPRE el caso de uso (perfil de people o dueño confirmado por people en
 * las evidencias); nunca llega del cliente (C10).
 *
 * El adaptador (`shared/infrastructure/http/documents-client.ts`) mapea los errores de documents a
 * `AppError` ya resueltos para el usuario, sin filtrar detalles aguas arriba; caída, timeout, 401/403
 * (clave mal provista: error de despliegue), status no previsto o contrato roto →
 * `SELF_UPSTREAM_UNAVAILABLE` (503, fail-closed).
 */
import type { Readable } from "node:stream";

import type { ErrorKey } from "../../../../shared/errors/error-catalog";

/** Quién llama: tenant del principal verificado y empleado resuelto en servidor. */
export interface DocumentsCaller {
  readonly tenantId: string;
  readonly employeeId: string;
}

/** Cabeceras de descarga de documents que el BFF reenvía tal cual (en minúsculas). */
export const FORWARDED_DOWNLOAD_HEADERS = [
  "content-type",
  "content-disposition",
  "cache-control",
  "x-content-type-options",
  "content-security-policy",
] as const;

export interface DocumentContentStream {
  /** Cuerpo binario en stream: el BFF nunca carga el fichero entero en memoria. */
  readonly stream: Readable;
  /** `Content-Length` declarado por documents, o `null` si no lo declara. */
  readonly contentLength: number | null;
  /** Cabeceras de descarga de documents presentes (subconjunto de `FORWARDED_DOWNLOAD_HEADERS`). */
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Aborta la descarga aguas arriba SIN haber servido nada, por decisión del propio BFF (MD-5 C-8: el
   * rastro de auditoría del acceso no se pudo persistir). Cierra el stream y el socket hacia documents
   * y NO cuenta como corte del cliente (`client_closed`) ni como plazo vencido en la métrica de cortes.
   * Idempotente. Solo tiene sentido ANTES de entregar `stream` a la respuesta.
   */
  discard(): void;
}

/** Qué error del catálogo corresponde a un 404 / 409 de documents en cada uso de `openContent`. */
export interface ContentErrorKeys {
  readonly notFound: ErrorKey;
  readonly pending: ErrorKey;
  /** 410 de documents (recurso que dejó de existir). Sin él, un 410 es un status no previsto (503). */
  readonly gone?: ErrorKey;
}

/**
 * Filtro de kind de `openContent` (revisión de guardian M-3): las descargas de EVIDENCIA piden
 * `?kind=OVERTIME_EVIDENCE` y documents responde 404 si el documento es de otro kind. Así una evidencia
 * nunca puede servir un recibo aunque `evidence_document_ids` contuviera otro id.
 */
export interface ContentOptions {
  readonly kind?: "OVERTIME_EVIDENCE";
}

/** Kinds que el empleado ve en su bóveda (contrato 4.5A §4; nunca `OVERTIME_EVIDENCE`). */
export const EMPLOYEE_DOCUMENT_KINDS = [
  "CONTRACT",
  "SUPPORT",
  "OTHER",
  "PAYSLIP",
  "SETTLEMENT",
  "UTILIDADES_SLIP",
] as const;
export type EmployeeDocumentKind = (typeof EMPLOYEE_DOCUMENT_KINDS)[number];

/** Tipos de la lista blanca de documents (contrato 4.5A §2). */
export const DOCUMENT_FILE_TYPES = ["pdf", "docx", "xlsx", "jpeg", "png", "webp"] as const;
export type DocumentFileType = (typeof DOCUMENT_FILE_TYPES)[number];

/** DTO mínimo de la bóveda del empleado (contrato 4.5A §4). */
export interface EmployeeDocument {
  readonly id: string;
  readonly kind: EmployeeDocumentKind;
  readonly originalFilename: string | null;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly sourceService: string | null;
}

export interface EmployeeDocumentsQuery {
  readonly kind?: EmployeeDocumentKind;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface DocumentsPageMeta {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly totalPages: number;
}

export interface EmployeeDocumentsPage {
  readonly items: readonly EmployeeDocument[];
  readonly meta: DocumentsPageMeta;
}

/** `purpose` de la política de subida. El portal del empleado solo sube evidencias. */
export const UPLOAD_PURPOSES = ["EVIDENCE"] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export interface AllowedFileType {
  readonly type: DocumentFileType;
  readonly mime: string;
  readonly extensions: readonly string[];
}

export interface UploadPolicy {
  readonly maxSizeMb: number;
  readonly technicalMaxSizeMb: number;
  readonly allowedTypes: readonly AllowedFileType[];
}

/** Techo técnico de subida (contrato 4.5A §2: 25 MB). El límite del tenant lo aplica documents. */
export const EVIDENCE_TECHNICAL_MAX_MB = 25;
export const EVIDENCE_TECHNICAL_MAX_BYTES = EVIDENCE_TECHNICAL_MAX_MB * 1024 * 1024;

export interface EvidenceUpload {
  /** Cuerpo crudo de la petición del usuario, en stream (nunca se bufferiza). */
  readonly body: Readable;
  /** Media type declarado por el usuario (sin parámetros, en minúsculas). */
  readonly contentType: string;
  /** `X-File-Name` tal como llegó: UTF-8 codificado con `%` (C9). */
  readonly encodedFileName: string;
  /** `Content-Length` declarado por el usuario, o `null` si llegó en chunked. */
  readonly contentLength: number | null;
}

export interface UploadedEvidence {
  readonly documentId: string;
  readonly sizeBytes: number;
  readonly detectedType: DocumentFileType;
}

export interface EvidenceVerification {
  readonly valid: readonly string[];
  readonly invalid: readonly string[];
}

// ───────────────────────────── Entregas (Lote 8.3B, brief común § 6.7) ─────────────────────────────

/** Estados de una entrega que el empleado puede ver (documents oculta PENDING, REVOKED y FAILED). */
export const VISIBLE_DELIVERY_STATUSES = ["DELIVERED", "READ", "ACKNOWLEDGED"] as const;
export type VisibleDeliveryStatus = (typeof VISIBLE_DELIVERY_STATUSES)[number];

/** Estados posibles tras `open` (ya abierta: `read_at` fijado). */
export const OPENED_DELIVERY_STATUSES = ["READ", "ACKNOWLEDGED"] as const;
export type OpenedDeliveryStatus = (typeof OPENED_DELIVERY_STATUSES)[number];

/** Una entrega recibida por el empleado (`GET /internal/employees/:id/deliveries`). */
export interface EmployeeDelivery {
  readonly id: string;
  readonly distributionId: string;
  /** Título y mensaje los ve el propio empleado; el BFF NUNCA los registra. */
  readonly title: string;
  readonly message: string | null;
  readonly requiresAcknowledgment: boolean;
  readonly status: VisibleDeliveryStatus;
  readonly deliveredAt: Date | null;
  readonly readAt: Date | null;
  readonly acknowledgedAt: Date | null;
  readonly hasDocument: boolean;
  readonly fileName: string | null;
}

export interface EmployeeDeliveriesQuery {
  readonly page?: number;
}

export interface EmployeeDeliveriesPage {
  readonly items: readonly EmployeeDelivery[];
  readonly meta: DocumentsPageMeta;
}

/** Estado de una entrega tras `open` o `acknowledge`. */
export interface DeliveryState {
  readonly id: string;
  readonly status: OpenedDeliveryStatus;
  readonly readAt: Date;
  readonly acknowledgedAt: Date | null;
}

// ───────────────────────────── Firma electrónica (Lote 8.4A, brief común § 2.3 y § 2.6) ─────────────────────────────

/** Bandeja de firma: pendientes (en curso) o historial (terminadas). */
export const SIGNATURE_SCOPES = ["pending", "history"] as const;
export type SignatureScope = (typeof SIGNATURE_SCOPES)[number];

export const SIGNATURE_SIGNER_ROLES = ["SIGNER", "APPROVER", "CC"] as const;
export type SignatureSignerRole = (typeof SIGNATURE_SIGNER_ROLES)[number];

/** Estados del firmante (brief común § 4). */
export const SIGNATURE_SIGNER_STATUSES = [
  "WAITING",
  "PENDING",
  "VIEWED",
  "SIGNED",
  "APPROVED",
  "DECLINED",
  "SKIPPED",
  "NOTIFIED",
  "LOCKED",
] as const;
export type SignatureSignerStatus = (typeof SIGNATURE_SIGNER_STATUSES)[number];

/** Estados (efectivos) de la solicitud (brief común § 4). */
export const SIGNATURE_REQUEST_STATUSES = [
  "IN_PROGRESS",
  "COMPLETING",
  "COMPLETED",
  "DECLINED",
  "VOIDED",
  "EXPIRED",
  "SEAL_FAILED",
] as const;
export type SignatureRequestStatus = (typeof SIGNATURE_REQUEST_STATUSES)[number];

export const SIGNATURE_ROUTINGS = ["SEQUENTIAL", "PARALLEL"] as const;
export type SignatureRouting = (typeof SIGNATURE_ROUTINGS)[number];

/** Catálogo cerrado de motivos de rechazo (brief común § 5.1). */
export const SIGNATURE_DECLINE_REASONS = [
  "CONTENT_DISAGREEMENT",
  "WRONG_RECIPIENT",
  "NEEDS_CHANGES",
  "OTHER",
] as const;
export type SignatureDeclineReason = (typeof SIGNATURE_DECLINE_REASONS)[number];

export const STEP_UP_METHODS = ["TOTP", "EMAIL_OTP"] as const;
export type StepUpMethod = (typeof STEP_UP_METHODS)[number];

/**
 * Quién llama en las rutas de firma: tenant del principal, empleado del perfil de people, usuario de
 * la SESIÓN verificada (`x-user-id`, nunca del cliente) y la IP y el UA del navegador ya saneados por
 * el controller (C-8; `null` = no se envía la cabecera y documents guarda NULL).
 */
export interface SignatureCaller extends DocumentsCaller {
  readonly userId: string;
  readonly clientIp: string | null;
  readonly clientUserAgent: string | null;
}

/** Vista del firmante para el propio empleado (bandeja, detalle y resultado de cada acción). */
export interface MySignature {
  readonly signerId: string;
  readonly requestId: string;
  /** Título y mensaje los ve el propio firmante; el BFF NUNCA los registra. */
  readonly title: string;
  readonly message: string | null;
  readonly role: SignatureSignerRole;
  readonly status: SignatureSignerStatus;
  readonly requestStatus: SignatureRequestStatus;
  readonly routing: SignatureRouting;
  readonly routingOrder: number;
  readonly expiresAt: Date;
  readonly viewedAt: Date | null;
  readonly actedAt: Date | null;
  readonly declineReasonCode: SignatureDeclineReason | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

export interface MySignaturesQuery {
  readonly scope: SignatureScope;
  /** Cursor opaco de documents (base64url). */
  readonly cursor?: string;
}

export interface MySignaturesPage {
  readonly items: readonly MySignature[];
  readonly nextCursor: string | null;
}

/** Reto de step-up abierto por documents en identity (`201`). */
export interface StepUpChallenge {
  readonly challengeId: string;
  readonly method: StepUpMethod;
  readonly expiresAt: Date;
}

export interface SignInput {
  readonly challengeId: string;
  readonly code: string;
  readonly typedName: string;
}

export interface ApproveInput {
  readonly challengeId: string;
  readonly code: string;
}

export interface DeclineInput {
  readonly reasonCode: SignatureDeclineReason;
  readonly comment: string | null;
}

/** Contenido de firma descargable: la versión congelada (`original`) o el PDF sellado (`final`). */
export type SignatureContentVariant = "original" | "final";

export interface IDocumentsClient {
  /**
   * `GET /internal/:id/content` con `x-employee-id` (C7). 404 → `errors.notFound`, 409 →
   * `errors.pending`; el resto → 503. Lectura: reintenta ante fallo transitorio (aún sin cuerpo).
   * Con `options.kind`, documents exige ese kind (`?kind=`) y responde 404 si no coincide.
   */
  openContent(
    caller: DocumentsCaller,
    documentId: string,
    errors: ContentErrorKeys,
    options?: ContentOptions,
  ): Promise<DocumentContentStream>;

  /** `GET /internal/employees/:employeeId/documents?kind&page&pageSize` (lectura). */
  listEmployeeDocuments(
    caller: DocumentsCaller,
    query: EmployeeDocumentsQuery,
  ): Promise<EmployeeDocumentsPage>;

  /** `GET /internal/upload-policy?purpose=` (lectura). El empleado no viaja: la política es del tenant. */
  getUploadPolicy(tenantId: string, purpose: UploadPurpose): Promise<UploadPolicy>;

  /**
   * `POST /internal/evidence` (ESCRITURA), cuerpo en stream. UN SOLO intento: el stream no se puede
   * repetir y la escritura no es idempotente (C7). 413 → `EVIDENCE_TOO_LARGE`, 415 →
   * `EVIDENCE_UNSUPPORTED_TYPE` (con los `errors` de documents), 429 → `RATE_LIMIT_EXCEEDED`, 422 →
   * `VALIDATION_FAILED`; el resto → 503. Más de `EVIDENCE_TECHNICAL_MAX_BYTES` → 413 sin terminar de
   * reenviar.
   */
  uploadEvidence(caller: DocumentsCaller, upload: EvidenceUpload): Promise<UploadedEvidence>;

  /**
   * `POST /internal/evidence/verify` (ESCRITURA, sin efectos): clasifica cada id en `valid` (evidencia
   * `CONFIRMED` del empleado y del tenant) o `invalid`. Una respuesta que no clasifica exactamente los
   * ids pedidos es contrato roto (503).
   */
  verifyEvidence(
    caller: DocumentsCaller,
    documentIds: readonly string[],
  ): Promise<EvidenceVerification>;

  /**
   * `GET /internal/employees/:employeeId/deliveries?page=` (LECTURA). Solo entregas visibles del
   * empleado (`DELIVERED|READ|ACKNOWLEDGED`).
   */
  listEmployeeDeliveries(
    caller: DocumentsCaller,
    query: EmployeeDeliveriesQuery,
  ): Promise<EmployeeDeliveriesPage>;

  /**
   * `POST /internal/employees/:employeeId/deliveries/:id/open` (ESCRITURA, idempotente en documents:
   * solo la primera vez fija `read_at`). 404/410 → `SELF_DELIVERY_NOT_FOUND`; el resto → 503.
   */
  openDelivery(caller: DocumentsCaller, deliveryId: string): Promise<DeliveryState>;

  /**
   * `GET /internal/employees/:employeeId/deliveries/:id/content` (LECTURA), en stream como
   * `openContent`. 404/410 → `SELF_DELIVERY_NOT_FOUND`; 409 (sin abrir) → `SELF_DELIVERY_NOT_OPENED`.
   */
  openDeliveryContent(caller: DocumentsCaller, deliveryId: string): Promise<DocumentContentStream>;

  /**
   * `POST /internal/employees/:employeeId/deliveries/:id/acknowledge` (ESCRITURA, idempotente).
   * 404/410 → `SELF_DELIVERY_NOT_FOUND`; 409 (no exige acuse o aún sin abrir) →
   * `SELF_DELIVERY_ACK_NOT_ALLOWED`; el resto → 503.
   */
  acknowledgeDelivery(caller: DocumentsCaller, deliveryId: string): Promise<DeliveryState>;

  /**
   * Firma electrónica (Lote 8.4A, brief común § 2.3). Todas las llamadas llevan `x-employee-id`,
   * `x-user-id` y, si las hay, `x-client-ip` / `x-client-ua`. Los rechazos de documents se propagan
   * con su MISMO código `DOCSIG…` y status (§ 2.6), solo los previstos para cada ruta; el resto → 503.
   *
   * LECTURA, con reintento transitorio: `listMySignatures`, `getMySignature` y las dos descargas.
   */
  listMySignatures(caller: SignatureCaller, query: MySignaturesQuery): Promise<MySignaturesPage>;

  getMySignature(caller: SignatureCaller, signerId: string): Promise<MySignature>;

  openMySignatureContent(
    caller: SignatureCaller,
    signerId: string,
    variant: SignatureContentVariant,
  ): Promise<DocumentContentStream>;

  /** `POST …/open` (ESCRITURA, idempotente en documents: se reintenta ante fallo transitorio). */
  openMySignature(caller: SignatureCaller, signerId: string): Promise<MySignature>;

  /**
   * ESCRITURA, UN SOLO intento (sin reintento transitorio): el step-up crea un reto y consume cupo, y
   * `sign`/`approve` consumen el código en identity; un reintento ciego no aporta nada.
   */
  startMySignatureStepUp(caller: SignatureCaller, signerId: string): Promise<StepUpChallenge>;

  signMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: SignInput,
  ): Promise<MySignature>;

  approveMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: ApproveInput,
  ): Promise<MySignature>;

  declineMySignature(
    caller: SignatureCaller,
    signerId: string,
    input: DeclineInput,
  ): Promise<MySignature>;
}
