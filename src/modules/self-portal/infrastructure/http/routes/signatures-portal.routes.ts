/**
 * Rutas de la firma electrónica del portal (Lote 8.4A, brief común § 2.6), bajo el prefijo
 * `/api/v1/self-service` (aplicado en `app.ts`). Espejo de las internas de documents (§ 2.3), todas con
 * `authenticate` + `self_service:read`:
 *   - `GET  /me/signatures?scope=pending|history&cursor`  bandeja           (LECTURA)
 *   - `GET  /me/signatures/:signerId`                     detalle           (LECTURA)
 *   - `POST /me/signatures/:signerId/open`                marca VIEWED      (ESCRITURA, sin cuerpo)
 *   - `GET  /me/signatures/:signerId/content`             versión congelada (LECTURA, stream)
 *   - `GET  /me/signatures/:signerId/final/content`       PDF sellado       (LECTURA, stream)
 *   - `POST /me/signatures/:signerId/step-up`             reto en identity  (ESCRITURA, sin cuerpo, 201)
 *   - `POST /me/signatures/:signerId/sign`                firmar            (ESCRITURA)
 *   - `POST /me/signatures/:signerId/approve`             aprobar           (ESCRITURA)
 *   - `POST /me/signatures/:signerId/decline`             rechazar          (ESCRITURA, sin step-up)
 *
 * Limitadores por usuario (§ 2.6), además del global por IP: step-up 5 cada 15 min; sign, approve y
 * decline 10/min (cupo común); open y las dos descargas 30/min (cupo común).
 *
 * Los rechazos de documents se propagan con su MISMO código `DOCSIG…` (§ 2.6): cada ruta documenta los
 * de su tabla en `SIGNATURE_ERRORS` (`documents-client.ts`).
 *
 * Todas declaran `schema` (DEC-16 = A); el `schema` NO valida: class-validator sigue siendo el validador.
 */
import type { FastifyInstance } from "fastify";

import { container } from "../../../../../shared/container";
import {
  SIGNATURE_ERRORS,
  signatureErrorKeys,
} from "../../../../../shared/infrastructure/http/documents-client";
import {
  authenticate,
  requirePermission,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import { userRateLimit } from "../../../../../shared/infrastructure/http/middlewares/rate-limit/user-rate-limit";
import {
  AUTHENTICATED_ROUTE_ERRORS,
  routeSchema,
} from "../../../../../shared/infrastructure/http/openapi/route-schema";
import type { ErrorKey } from "../../../../../shared/errors/error-catalog";
import {
  ApproveMySignatureRequestDto,
  DeclineMySignatureRequestDto,
  MySignatureDto,
  MySignatureParamsDto,
  MySignaturesPageDto,
  MySignaturesQueryDto,
  SignMySignatureRequestDto,
  StepUpChallengeDto,
} from "../../../application/dtos/self-portal-signatures.dto";
import { SignaturesPortalController } from "../controllers/signatures-portal.controller";
import { DOWNLOAD_RESPONSE } from "./documents-portal.routes";

const READ_PERMISSION = "self_service:read";
const TAG = "Portal del colaborador";

/** § 2.6: retos de step-up por usuario cada 15 min. */
export const SIGNATURE_STEP_UPS_PER_WINDOW = 5;
const STEP_UP_WINDOW_MS = 15 * 60_000;
/** § 2.6: sign + approve + decline por usuario y minuto (cupo común). */
export const SIGNATURE_ACTIONS_PER_MINUTE = 10;
/** § 2.6: open + content + final/content por usuario y minuto (cupo común). */
export const SIGNATURE_VIEWS_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

/** Errores comunes de toda ruta de firma: perfil sin vincular y documents caído / contrato roto. */
const COMMON_ERRORS: readonly ErrorKey[] = [
  ...AUTHENTICATED_ROUTE_ERRORS,
  "VALIDATION_FAILED",
  "SELF_PROFILE_NOT_LINKED",
  "SELF_UPSTREAM_UNAVAILABLE",
];

const errorsOf = (table: keyof typeof SIGNATURE_ERRORS): readonly ErrorKey[] => [
  ...COMMON_ERRORS,
  ...signatureErrorKeys(SIGNATURE_ERRORS[table]),
];

const PRIVACY_NOTE =
  "El usuario sale de la sesión verificada y el empleado del perfil: nunca del cliente. Una participación ajena (otro empleado u otro usuario) o inexistente responde 404 DOCSIG0004 sin distinguir.";

export const registerSignaturesPortalRoutes = (app: FastifyInstance): void => {
  const controller = container.resolve(SignaturesPortalController);
  const guard = [authenticate, requirePermission(READ_PERMISSION)];
  const viewLimiter = userRateLimit(app, {
    name: "signature-view",
    max: SIGNATURE_VIEWS_PER_MINUTE,
    timeWindowMs: ONE_MINUTE_MS,
  });
  const stepUpLimiter = userRateLimit(app, {
    name: "signature-step-up",
    max: SIGNATURE_STEP_UPS_PER_WINDOW,
    timeWindowMs: STEP_UP_WINDOW_MS,
  });
  const actionLimiter = userRateLimit(app, {
    name: "signature-action",
    max: SIGNATURE_ACTIONS_PER_MINUTE,
    timeWindowMs: ONE_MINUTE_MS,
  });

  app.get(
    "/me/signatures",
    {
      preHandler: guard,
      schema: routeSchema({
        operationId: "listMySignatures",
        summary: "Bandeja de firma del empleado autenticado (pendientes o historial), por cursor.",
        description: `scope=pending (por defecto) o history; cursor = next_cursor de la página anterior. Cualquier otro parámetro (p. ej. employee_id) → 422 SSVCOM0001 sin llamar a documents. ${PRIVACY_NOTE} documents o people caídos, o contrato roto → 503.`,
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MySignaturesQueryDto,
        response: { description: "Página de la bandeja de firma.", data: MySignaturesPageDto },
        errors: COMMON_ERRORS,
      }),
    },
    (request, reply) => controller.mySignatures(request, reply),
  );

  app.get(
    "/me/signatures/:signerId",
    {
      preHandler: guard,
      schema: routeSchema({
        operationId: "getMySignature",
        summary: "Detalle de mi participación en una solicitud de firma.",
        description: `Sin parámetros de query (→ 422 SSVCOM0001). ${PRIVACY_NOTE}`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        response: { description: "Mi participación.", data: MySignatureDto },
        errors: errorsOf("read"),
      }),
    },
    (request, reply) => controller.detail(request, reply),
  );

  app.post(
    "/me/signatures/:signerId/open",
    {
      preHandler: [...guard, viewLimiter],
      schema: routeSchema({
        operationId: "openMySignature",
        summary: "Abre el documento a firmar (fija viewed_at) y devuelve mi participación.",
        description: `Sin cuerpo ni query (→ 422 SSVCOM0001). Idempotente: solo la primera llamada registra la evidencia VIEWED (con la IP y el navegador). Debe llamarse antes de pedir el contenido y antes del step-up. ${PRIVACY_NOTE} Límite: 30/min por usuario (común con las descargas).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        response: { description: "Mi participación tras abrir.", data: MySignatureDto },
        errors: errorsOf("open"),
      }),
    },
    (request, reply) => controller.open(request, reply),
  );

  app.get(
    "/me/signatures/:signerId/content",
    {
      preHandler: [...guard, viewLimiter],
      schema: routeSchema({
        operationId: "downloadMySignatureContent",
        summary: "Descarga la versión congelada del documento a firmar (ya abierto).",
        description: `Binario en stream, sin envelope, con las cabeceras de descarga de documents. 409 DOCSIG0012 si aún no se abrió (primero POST …/open). Sin parámetros de query (→ 422 SSVCOM0001). ${PRIVACY_NOTE} Límite: 30/min por usuario (común con open y el PDF final).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        response: DOWNLOAD_RESPONSE,
        errors: errorsOf("content"),
      }),
    },
    (request, reply) => controller.content(request, reply),
  );

  app.get(
    "/me/signatures/:signerId/final/content",
    {
      preHandler: [...guard, viewLimiter],
      schema: routeSchema({
        operationId: "downloadMySignatureFinalContent",
        summary: "Descarga el PDF sellado de una solicitud de firma completada.",
        description: `Binario en stream, sin envelope. Solo con la solicitud COMPLETED (si no, 409 DOCSIG0007). Sin parámetros de query (→ 422 SSVCOM0001). ${PRIVACY_NOTE} Límite: 30/min por usuario (común con open y el contenido).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        response: DOWNLOAD_RESPONSE,
        errors: errorsOf("final"),
      }),
    },
    (request, reply) => controller.finalContent(request, reply),
  );

  app.post(
    "/me/signatures/:signerId/step-up",
    {
      preHandler: [...guard, stepUpLimiter],
      schema: routeSchema({
        operationId: "startMySignatureStepUp",
        summary: "Pide el código de verificación (step-up) para firmar o aprobar.",
        description: `Sin cuerpo ni query (→ 422 SSVCOM0001). documents abre en identity un reto ligado a este usuario y a esta firma: con TOTP activo, method TOTP (el código de la app); si no, EMAIL_OTP (código por correo). Un solo intento, sin reintentos. ${PRIVACY_NOTE} Límite: 5 cada 15 min por usuario.`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        response: { description: "Reto abierto.", status: 201, data: StepUpChallengeDto },
        errors: errorsOf("stepUp"),
      }),
    },
    (request, reply) => controller.stepUp(request, reply),
  );

  app.post(
    "/me/signatures/:signerId/sign",
    {
      preHandler: [...guard, actionLimiter],
      schema: routeSchema({
        operationId: "signMySignature",
        summary: "Firma el documento con el código del step-up y el nombre tecleado.",
        description: `Cuerpo { challenge_id, code (6 dígitos), typed_name (1–200) }; cualquier otro campo → 422 SSVCOM0001. 422 DOCSIG0017 con errors[attempts_left] si el código no es válido; 423 DOCSIG0018 con errors[locked_until] si la verificación quedó bloqueada. Idempotente por estado en documents; un solo intento desde el BFF. ${PRIVACY_NOTE} Límite: 10/min por usuario (común con approve y decline).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        body: SignMySignatureRequestDto,
        response: { description: "Mi participación firmada.", data: MySignatureDto },
        errors: errorsOf("act"),
      }),
    },
    (request, reply) => controller.sign(request, reply),
  );

  app.post(
    "/me/signatures/:signerId/approve",
    {
      preHandler: [...guard, actionLimiter],
      schema: routeSchema({
        operationId: "approveMySignature",
        summary: "Aprueba el documento con el código del step-up.",
        description: `Cuerpo { challenge_id, code (6 dígitos) }; cualquier otro campo → 422 SSVCOM0001. Mismos rechazos que sign. ${PRIVACY_NOTE} Límite: 10/min por usuario (común con sign y decline).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        body: ApproveMySignatureRequestDto,
        response: { description: "Mi participación aprobada.", data: MySignatureDto },
        errors: errorsOf("act"),
      }),
    },
    (request, reply) => controller.approve(request, reply),
  );

  app.post(
    "/me/signatures/:signerId/decline",
    {
      preHandler: [...guard, actionLimiter],
      schema: routeSchema({
        operationId: "declineMySignature",
        summary: "Rechaza la firma con un motivo del catálogo (sin step-up).",
        description: `Cuerpo { reason_code: CONTENT_DISAGREEMENT | WRONG_RECIPIENT | NEEDS_CHANGES | OTHER, comment? (≤ 500) }; cualquier otro campo → 422 SSVCOM0001. Rechazar cierra la solicitud para todos. ${PRIVACY_NOTE} Límite: 10/min por usuario (común con sign y approve).`,
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MySignatureParamsDto,
        body: DeclineMySignatureRequestDto,
        response: { description: "Mi participación rechazada.", data: MySignatureDto },
        errors: errorsOf("decline"),
      }),
    },
    (request, reply) => controller.decline(request, reply),
  );
};
