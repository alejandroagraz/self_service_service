/**
 * Rutas de la bóveda documental propia y de la subida de evidencias del portal (Lote 4.5A, contrato
 * `lote-4.5a-contratos.md` §6), bajo el prefijo `/api/v1/self-service` (aplicado en `server.ts`):
 *   - `GET /me/documents` y `GET /me/documents/:documentId/content` (`self_service:read`);
 *   - `GET /me/documents/upload-policy` y `POST /me/evidence` (`self_service:punch`);
 *   - documentos recibidos por distribución (Lote 8.3B, brief común § 7, `self_service:read`):
 *     `GET /me/deliveries`, `POST /me/deliveries/:deliveryId/open`,
 *     `GET /me/deliveries/:deliveryId/content` y `POST /me/deliveries/:deliveryId/acknowledge`. El BFF
 *     usa la clave de LECTURA de documents para listar y descargar y la de ESCRITURA SOLO para `open` y
 *     `acknowledge` (D-8.3-9). `open` y `acknowledge` no llevan cuerpo.
 *
 * `POST /me/evidence` recibe el fichero como cuerpo binario CRUDO (no multipart, no JSON): se registra en
 * su propio ámbito encapsulado, que retira los parsers heredados y monta uno de PASO DIRECTO (el cuerpo
 * llega al controller como stream sin leer). Así ninguna otra ruta del servicio acepta binario ni ve
 * alterado su `bodyLimit` (C1). El `bodyLimit` de 25 MB de la ruta documenta el techo; el control real es
 * el pre-chequeo de `Content-Length` del controller y el contador del cliente de documents (Fastify no
 * aplica `bodyLimit` a un parser de paso directo).
 *
 * Limitadores por usuario (C8), además del global por IP: 20 subidas/min, 60 descargas/min (bóveda y
 * entregas comparten cupo) y 30 acciones de entrega/min (`open` + `acknowledge`).
 *
 * Todas declaran `schema` (DEC-16 = A); el `schema` NO valida: class-validator sigue siendo el validador.
 */
import type { FastifyInstance } from "fastify";

import { container } from "../../../../../shared/container";
import {
  authenticate,
  requirePermission,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import { userRateLimit } from "../../../../../shared/infrastructure/http/middlewares/rate-limit/user-rate-limit";
import {
  AUTHENTICATED_ROUTE_ERRORS,
  routeSchema,
} from "../../../../../shared/infrastructure/http/openapi/route-schema";
import {
  MyDeliveriesQueryDto,
  MyDeliveryDto,
  MyDeliveryParamsDto,
  MyDeliveryStateDto,
} from "../../../application/dtos/self-portal-deliveries.dto";
import {
  EvidenceUploadHeadersDto,
  MyDocumentContentParamsDto,
  MyDocumentDto,
  MyDocumentsQueryDto,
  MyUploadPolicyQueryDto,
  UploadedEvidenceDto,
  UploadPolicyDto,
} from "../../../application/dtos/self-portal-documents.dto";
import { EVIDENCE_TECHNICAL_MAX_BYTES } from "../../../application/ports/documents-client.port";
import { DeliveriesPortalController } from "../controllers/deliveries-portal.controller";
import { DocumentsPortalController } from "../controllers/documents-portal.controller";

const READ_PERMISSION = "self_service:read";
const PUNCH_PERMISSION = "self_service:punch";
const TAG = "Portal del colaborador";

/** C8: subidas de evidencia por usuario y minuto (contrato §6). */
export const EVIDENCE_UPLOADS_PER_MINUTE = 20;
/** Descargas de contenido por usuario y minuto (decisión del BFF: documents descifra en memoria). */
export const CONTENT_DOWNLOADS_PER_MINUTE = 60;
/** `open` + `acknowledge` de entregas por usuario y minuto (escrituras en documents, Lote 8.3B). */
export const DELIVERY_ACTIONS_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

/** Media types que documents admite como evidencia (contrato §2: pdf, jpeg, png, webp). */
const EVIDENCE_CONTENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

/** Respuesta binaria de una descarga (sin envelope). */
export const DOWNLOAD_RESPONSE = {
  description: "Contenido del documento.",
  raw: {
    content: {
      "application/octet-stream": { schema: { type: "string", format: "binary" } },
    },
  },
} as const;

export const contentDownloadLimiter = (app: FastifyInstance) =>
  userRateLimit(app, {
    name: "content-download",
    max: CONTENT_DOWNLOADS_PER_MINUTE,
    timeWindowMs: ONE_MINUTE_MS,
  });

export const registerDocumentsPortalRoutes = (app: FastifyInstance): void => {
  const controller = container.resolve(DocumentsPortalController);
  const deliveries = container.resolve(DeliveriesPortalController);
  const downloadLimiter = contentDownloadLimiter(app);
  const deliveryActionLimiter = userRateLimit(app, {
    name: "delivery-action",
    max: DELIVERY_ACTIONS_PER_MINUTE,
    timeWindowMs: ONE_MINUTE_MS,
  });

  app.get(
    "/me/documents",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyDocuments",
        summary: "Documentos propios del empleado autenticado (bóveda), paginados.",
        description:
          "Solo documentos CONFIRMED del propio empleado de los tipos CONTRACT, SUPPORT, OTHER, PAYSLIP, SETTLEMENT y UTILIDADES_SLIP (nunca evidencias de horas extra). El empleado se resuelve en el servidor: un employeeId u otro parámetro no declarado → 422 SSVCOM0001. documents o people caídos → 503.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MyDocumentsQueryDto,
        response: {
          description: "Página de documentos propios.",
          list: [MyDocumentDto],
          paginated: true,
        },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.myDocuments(request, reply),
  );

  app.get(
    "/me/documents/upload-policy",
    {
      preHandler: [authenticate, requirePermission(PUNCH_PERMISSION)],
      schema: routeSchema({
        operationId: "getMyUploadPolicy",
        summary: "Política de subida de evidencias del tenant (tamaño y tipos admitidos).",
        description:
          "?purpose=EVIDENCE (único admitido; por defecto). maxSizeMb es el límite del tenant y technicalMaxSizeMb el techo fijo (25); allowedTypes, la intersección de pdf/jpeg/png/webp con los tipos del tenant. Cualquier otro parámetro → 422 SSVCOM0001. documents caído → 503.",
        tags: [TAG],
        permission: PUNCH_PERMISSION,
        querystring: MyUploadPolicyQueryDto,
        response: { description: "Política de subida.", data: UploadPolicyDto },
        errors: [...AUTHENTICATED_ROUTE_ERRORS, "VALIDATION_FAILED", "SELF_UPSTREAM_UNAVAILABLE"],
      }),
    },
    (request, reply) => controller.uploadPolicy(request, reply),
  );

  app.get(
    "/me/documents/:documentId/content",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION), downloadLimiter],
      schema: routeSchema({
        operationId: "downloadMyDocumentContent",
        summary: "Descarga un documento propio del empleado autenticado.",
        description:
          "Binario en stream, sin envelope, con las cabeceras de descarga de documents (Content-Type según el tipo detectado, Content-Disposition attachment, Cache-Control no-store, nosniff). Un documento ajeno, inexistente, sin confirmar o de un tipo no visible responde 404 SSVDOC0001 sin distinguirlos. Sin parámetros de query (→ 422 SSVCOM0001). Límite: 60 descargas/min por usuario.",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyDocumentContentParamsDto,
        response: DOWNLOAD_RESPONSE,
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_DOCUMENT_NOT_FOUND",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.myDocumentContent(request, reply),
  );

  // ───── Documentos recibidos por distribución (Lote 8.3B, brief común § 7) ─────

  app.get(
    "/me/deliveries",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyDeliveries",
        summary: "Documentos recibidos por distribución del empleado autenticado, paginados.",
        description:
          "Solo entregas DELIVERED, READ o ACKNOWLEDGED del propio empleado (nunca PENDING, REVOKED ni FAILED). El empleado se resuelve en el servidor: un employeeId u otro parámetro no declarado → 422 SSVCOM0001. documents o people caídos, o contrato roto → 503.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MyDeliveriesQueryDto,
        response: {
          description: "Página de documentos recibidos.",
          list: [MyDeliveryDto],
          paginated: true,
        },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => deliveries.myDeliveries(request, reply),
  );

  app.post(
    "/me/deliveries/:deliveryId/open",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION), deliveryActionLimiter],
      schema: routeSchema({
        operationId: "openMyDelivery",
        summary: "Abre un documento recibido (fija la primera apertura) y devuelve su estado.",
        description:
          "Sin cuerpo ni query (→ 422 SSVCOM0001). Idempotente: solo la primera llamada fija readAt (READ). Debe llamarse antes de pedir el contenido. Una entrega ajena, inexistente o no visible responde 404 SSVDOC0002 sin distinguirlas. Límite: 30 acciones/min por usuario.",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyDeliveryParamsDto,
        response: { description: "Estado de la entrega tras abrirla.", data: MyDeliveryStateDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_DELIVERY_NOT_FOUND",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => deliveries.open(request, reply),
  );

  app.get(
    "/me/deliveries/:deliveryId/content",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION), downloadLimiter],
      schema: routeSchema({
        operationId: "downloadMyDeliveryContent",
        summary: "Descarga el PDF de un documento recibido ya abierto.",
        description:
          "Binario en stream, sin envelope, con las cabeceras de descarga de documents. 409 SSVDOC0003 si la entrega aún no se abrió (primero POST …/open). Una entrega ajena, inexistente o no visible responde 404 SSVDOC0002 sin distinguirlas. Sin parámetros de query (→ 422 SSVCOM0001). Límite: 60 descargas/min por usuario (compartido con la bóveda).",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyDeliveryParamsDto,
        response: DOWNLOAD_RESPONSE,
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_DELIVERY_NOT_FOUND",
          "SELF_DELIVERY_NOT_OPENED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => deliveries.content(request, reply),
  );

  app.post(
    "/me/deliveries/:deliveryId/acknowledge",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION), deliveryActionLimiter],
      schema: routeSchema({
        operationId: "acknowledgeMyDelivery",
        summary:
          "Registra «He leído y acepto» sobre un documento recibido (no es una firma electrónica).",
        description:
          "Sin cuerpo ni query (→ 422 SSVCOM0001). Idempotente: solo la primera llamada fija acknowledgedAt (ACKNOWLEDGED). 409 SSVDOC0004 si la entrega no exige acuse o aún no se abrió. Una entrega ajena, inexistente o no visible responde 404 SSVDOC0002. Límite: 30 acciones/min por usuario.",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyDeliveryParamsDto,
        response: { description: "Estado de la entrega tras el acuse.", data: MyDeliveryStateDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_DELIVERY_NOT_FOUND",
          "SELF_DELIVERY_ACK_NOT_ALLOWED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => deliveries.acknowledge(request, reply),
  );

  // Ámbito propio: solo esta ruta acepta un cuerpo binario crudo (C1).
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, payload, done) => {
      // Paso directo: el cuerpo NO se lee aquí; el controller lo reenvía en stream a documents.
      done(null, payload);
    });

    scope.post(
      "/me/evidence",
      {
        bodyLimit: EVIDENCE_TECHNICAL_MAX_BYTES,
        preHandler: [
          authenticate,
          requirePermission(PUNCH_PERMISSION),
          userRateLimit(scope, {
            name: "evidence-upload",
            max: EVIDENCE_UPLOADS_PER_MINUTE,
            timeWindowMs: ONE_MINUTE_MS,
          }),
        ],
        schema: routeSchema({
          operationId: "uploadMyOvertimeEvidence",
          summary: "Sube una evidencia de horas extra del empleado autenticado.",
          description:
            "Cuerpo = el fichero en binario crudo (no multipart), con Content-Type del fichero y X-File-Name (nombre original en UTF-8 codificado con %). Se reenvía en stream a documents, que verifica la firma real, el tamaño del tenant y la confirma en la misma llamada; un solo intento (sin reintentos). 413 SSVDOC0009 si supera el límite del tenant o 25 MB (errors[{field:max_size_mb}]); 415 SSVDOC0010 si el contenido no es pdf/jpeg/png/webp admitido o no coincide con el declarado (errors de documents); 422 SSVCOM0001 si X-File-Name falta o es inválida; 429 si se supera la cuota (20/min por usuario, o 30 evidencias por empleado en 24 h); documents caído → 503.",
          tags: [TAG],
          permission: PUNCH_PERMISSION,
          headers: EvidenceUploadHeadersDto,
          rawBody: { contentTypes: [...EVIDENCE_CONTENT_TYPES] as [string, ...string[]] },
          response: { description: "Evidencia subida.", status: 201, data: UploadedEvidenceDto },
          errors: [
            ...AUTHENTICATED_ROUTE_ERRORS,
            "MALFORMED_REQUEST",
            "UNSUPPORTED_MEDIA_TYPE",
            "VALIDATION_FAILED",
            "EVIDENCE_TOO_LARGE",
            "EVIDENCE_UNSUPPORTED_TYPE",
            "SELF_PROFILE_NOT_LINKED",
            "SELF_UPSTREAM_UNAVAILABLE",
          ],
        }),
      },
      (request, reply) => controller.uploadEvidence(request, reply),
    );
  });
};
