/**
 * Rutas de encuestas eNPS del portal (GAP-048, Lote 4.6B, contrato compartido 4), bajo el prefijo
 * `/api/v1/self-service` (aplicado en `server.ts`). Expuestas por Traefik, de cara al usuario
 * autenticado:
 *   - `GET /me/enps` (`self_service:read`, como el resto de lecturas `/me`): encuestas pendientes.
 *   - `POST /me/enps/:campaignId` (`self_service:punch`, el permiso de las escrituras `/me` del
 *     empleado, como `/me/overtime-exceptions`): respuesta anónima.
 *
 * El empleado lo resuelve el servidor (people) y viaja a talent en cabecera (C-69). El POST se envía UNA
 * sola vez (C-73). Ambas declaran `schema` (DEC-16 = A); el `schema` NO valida: class-validator sigue
 * siendo el validador.
 */
import type { FastifyInstance } from "fastify";

import { container } from "../../../../../shared/container";
import {
  authenticate,
  requirePermission,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import {
  AUTHENTICATED_ROUTE_ERRORS,
  routeSchema,
} from "../../../../../shared/infrastructure/http/openapi/route-schema";
import {
  EnpsCampaignParamsDto,
  MyPendingEnpsDto,
  SubmitEnpsResponseRequestDto,
  SubmittedEnpsResponseDto,
} from "../../../application/dtos/self-portal-enps.dto";
import { EnpsPortalController } from "../controllers/enps-portal.controller";

const READ_PERMISSION = "self_service:read";
const PUNCH_PERMISSION = "self_service:punch";
const TAG = "Portal del colaborador";

const BODY_ERRORS = ["MALFORMED_REQUEST", "UNSUPPORTED_MEDIA_TYPE", "PAYLOAD_TOO_LARGE"] as const;

export const registerEnpsPortalRoutes = (app: FastifyInstance): void => {
  const controller = container.resolve(EnpsPortalController);

  app.get(
    "/me/enps",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyPendingEnps",
        summary: "Encuestas eNPS pendientes del empleado autenticado.",
        description:
          "Campañas OPEN cuya ventana (VET) incluye hoy y que el empleado aún no ha respondido, ordenadas por endsOn. El empleado se resuelve en el servidor; si talent no lo reconoce como ACTIVE, la lista es vacía. Sin parámetros de query (cualquiera → 422 SSVCOM0001). people o talent caídos → 503.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Encuestas pendientes.", data: MyPendingEnpsDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.pending(request, reply),
  );

  app.post(
    "/me/enps/:campaignId",
    {
      preHandler: [authenticate, requirePermission(PUNCH_PERMISSION)],
      schema: routeSchema({
        operationId: "submitMyEnpsResponse",
        summary: "Responde de forma anónima una encuesta eNPS.",
        description:
          "score entero 0–10; comment opcional (se recorta; vacío o null = sin comentario; ≤ 500). Un employeeId en el cuerpo o cualquier campo no declarado → 422 SSVCOM0001; los mensajes de validación no repiten el valor. La respuesta se guarda sin vínculo con el empleado. 409 SSVENP0001 si ya respondió; 404 SSVENP0002 si la campaña no existe o el empleado no está activo; 422 SSVENP0003 si no está abierta o está fuera de plazo. UN solo envío a talent, sin reintento: timeout o caída → 503 (el portal no reintenta automáticamente).",
        tags: [TAG],
        permission: PUNCH_PERMISSION,
        params: EnpsCampaignParamsDto,
        body: SubmitEnpsResponseRequestDto,
        response: {
          description: "Respuesta registrada.",
          status: 201,
          data: SubmittedEnpsResponseDto,
        },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          ...BODY_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "ENPS_ALREADY_RESPONDED",
          "ENPS_CAMPAIGN_NOT_FOUND",
          "ENPS_CAMPAIGN_NOT_OPEN",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.submit(request, reply),
  );
};
