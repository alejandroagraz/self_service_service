/**
 * Rutas del portal del colaborador (prefijo `/api/v1/self-service`, aplicado en `server.ts`).
 * Expuestas por Traefik y de cara al usuario autenticado. Cada una exige token válido (`authenticate`)
 * y el permiso correspondiente del catálogo de identity:
 *   - lecturas del propio empleado (`/me/profile`, `/me/clock-status`, `/me/payslips`,
 *     `/me/payslips/:payslipId/content`, `/me/celebrations`, `/me/absences`, `/me/punctuality`):
 *     `self_service:read`.
 *   - lectura de manager (`/me/team-status`): `team:read` (si falta, el preHandler responde 403).
 *   - escritura (`/me/clock-punch`, `/me/shift-overruns/:sessionId/answer`): `self_service:punch`.
 *
 * La ruta solo declara método, path, hooks y su `schema` de documentación, y delega en el controller
 * resuelto del contenedor. DEC-16 = A (modo transitorio): las rutas nuevas o modificadas desde el Lote
 * 3.3 (`/me/profile`, `/me/clock-status`, `/me/clock-punch`, desde el 4.2
 * `/me/payslips/:payslipId/content`, desde el 4.4A `/me/absences` y desde el 4.4B1
 * `/me/shift-overruns/:sessionId/answer`) declaran `schema` (`routeSchema`); el
 * resto lo completa el Lote 6.1. El `schema` NO valida: class-validator sigue siendo el validador.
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
  ClockPunchHeadersDto,
  ClockPunchRequestDto,
  ClockPunchResultDto,
  ClockStatusDto,
  EmployeeSelfProfileDto,
  MyAbsenceRequestDto,
  MyAbsencesQueryDto,
  MyMonthAbsenceDto,
  PayslipContentParamsDto,
  ShiftOverrunAnswerParamsDto,
  ShiftOverrunAnswerRequestDto,
  ShiftOverrunAnswerResultDto,
} from "../../../application/dtos/self-portal.dto";
import { SelfPortalController } from "../controllers/self-portal.controller";

const READ_PERMISSION = "self_service:read";
const PUNCH_PERMISSION = "self_service:punch";
const TAG = "Portal del colaborador";

export const registerSelfPortalRoutes = (app: FastifyInstance): void => {
  const controller = container.resolve(SelfPortalController);

  app.get(
    "/me/profile",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "getMySelfServiceProfile",
        summary: "Perfil de autoservicio del empleado autenticado.",
        description:
          "currentClockStatus sale de la misma fuente que GET /me/clock-status (jornada vigente de people, GAP-043); si people no la devuelve, degrada a NOT_STARTED.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Perfil del colaborador.", data: EmployeeSelfProfileDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.profile(request, reply),
  );

  app.get(
    "/me/clock-status",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "getMyClockStatus",
        summary: "Estado de jornada real del empleado autenticado (jornada vigente de people).",
        description:
          "Fuente: la jornada consolidada de people (work-sessions/current, GAP-043): sessionId, sessionStatus, overrun (aviso de fin de turno pendiente), postCloseCheckoutAt y unrecordedOvertimeMinutes; status se traduce de ella (ON_BREAK = onBreak de people). shift/window salen de active-shift: el turno programado de la jornada vigente o, sin él, la ventana [inicio − ventana previa, min(fin + umbral de abandono, apertura del turno siguiente)) que contiene ahora, la siguiente asignación o la última de hoy; sin turno ese día, día natural VET (window = null). people o time caídos → 503.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Estado de jornada.", data: ClockStatusDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.clockStatus(request, reply),
  );

  app.get(
    "/me/payslips",
    { preHandler: [authenticate, requirePermission("self_service:read")] },
    (request, reply) => controller.payslips(request, reply),
  );

  app.get(
    "/me/payslips/:payslipId/content",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "downloadMyPayslipContent",
        summary: "Descarga el PDF de un recibo de pago del empleado autenticado (GAP-012).",
        description:
          'Binario application/pdf en stream, sin envelope, con Content-Disposition attachment; filename="recibo-<periodo>.pdf". El recibo debe estar en la lista del propio empleado (GET /me/payslips): uno ajeno o inexistente responde 404 SSVSLF0003 sin distinguirlos. 409 SSVSLF0004 si el PDF aún no está acuñado o confirmado.',
        tags: [TAG],
        permission: READ_PERMISSION,
        params: PayslipContentParamsDto,
        response: {
          description: "PDF del recibo.",
          raw: {
            content: {
              "application/pdf": { schema: { type: "string", format: "binary" } },
            },
          },
        },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_PAYSLIP_NOT_FOUND",
          "SELF_PAYSLIP_DOCUMENT_PENDING",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.payslipContent(request, reply),
  );

  app.post(
    "/me/clock-punch",
    {
      preHandler: [authenticate, requirePermission(PUNCH_PERMISSION)],
      schema: routeSchema({
        operationId: "punchMyClock",
        summary: "Registra una marcación (entrada, pausa o salida) del empleado autenticado.",
        description:
          'Marcación síncrona contra la jornada de people (única autoridad, GAP-043). Idempotency-Key opcional (UUID v4 por pulsación, el mismo en sus reintentos): la marcación y su evento no se duplican; inválida o reutilizada para otra marcación → 422 SSVCOM0001. 409 SSVCLK0002 si ya hay una jornada abierta (errors[{field:"openSessionId"},{field:"abandonAt"}]), si la jornada de la ventana o del día ya está cerrada (errors[{field:"closedSessionId"},{field:"closedSessionStatus"}]; ABSENT = falta, no «jornada cerrada») o si se marca salida/pausa sin jornada abierta; 409 SSVCLK0003 si la entrada es anterior a la apertura de la ventana (errors[{field:"opensAt"}] si se conoce, más closedSessionId y closedSessionStatus si la jornada del turno vigente ya está cerrada); 422 SSVCLK0001 si el reloj se desvía más de 5 min del de people; 403 SSVCOM0003 si people no reconoce al usuario como dueño de la ficha; 503 si people no responde (nada se escribe). timestamp es el instante oficial de people.',
        tags: [TAG],
        permission: PUNCH_PERMISSION,
        headers: ClockPunchHeadersDto,
        body: ClockPunchRequestDto,
        response: { description: "Marcación registrada.", data: ClockPunchResultDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "MALFORMED_REQUEST",
          "UNSUPPORTED_MEDIA_TYPE",
          "PAYLOAD_TOO_LARGE",
          "VALIDATION_FAILED",
          "CLOCK_PUNCH_INVALID",
          "CLOCK_PUNCH_INVALID_TRANSITION",
          "CLOCK_PUNCH_OUTSIDE_SHIFT_WINDOW",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.punch(request, reply),
  );

  app.post(
    "/me/shift-overruns/:sessionId/answer",
    {
      preHandler: [authenticate, requirePermission(PUNCH_PERMISSION)],
      schema: routeSchema({
        operationId: "answerMyShiftOverrun",
        summary: "Responde al aviso de fin de turno de una jornada propia (GAP-043).",
        description:
          "answer CONTINUE («Sigo trabajando») o END («Terminé»). El empleado se resuelve en el servidor; una jornada inexistente o ajena responde 404 SSVSHF0001 sin distinguirlas. 409 SSVSHF0002 si no hay ningún aviso abierto (ya respondido, jornada cerrada o vencida). Repetir la misma respuesta ya aplicada devuelve 200 con el mismo estado. people caído → 503.",
        tags: [TAG],
        permission: PUNCH_PERMISSION,
        params: ShiftOverrunAnswerParamsDto,
        body: ShiftOverrunAnswerRequestDto,
        response: { description: "Respuesta registrada.", data: ShiftOverrunAnswerResultDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "MALFORMED_REQUEST",
          "UNSUPPORTED_MEDIA_TYPE",
          "PAYLOAD_TOO_LARGE",
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SHIFT_OVERRUN_SESSION_NOT_FOUND",
          "SHIFT_OVERRUN_NOT_OPEN",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.answerShiftOverrun(request, reply),
  );

  app.get(
    "/me/celebrations",
    { preHandler: [authenticate, requirePermission("self_service:read")] },
    (request, reply) => controller.celebrations(request, reply),
  );

  app.post(
    "/me/celebrations/greet",
    { preHandler: [authenticate, requirePermission("self_service:read")] },
    (request, reply) => controller.greet(request, reply),
  );

  app.delete(
    "/me/celebrations/greet",
    { preHandler: [authenticate, requirePermission("self_service:read")] },
    (request, reply) => controller.ungreet(request, reply),
  );

  app.get(
    "/me/absences",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyAbsences",
        summary: "Ausencias del empleado autenticado: del mes (calendario) o solicitudes del año.",
        description:
          "?year=AAAA (2000–2100): todas las solicitudes propias cuyo rango intersecta el año, de cualquier estado, por startDate desc y sin paginar (ítems MyAbsenceRequestDto, GAP-022 §5). ?month=AAAA-MM, o sin ninguno (mes corriente UTC): ausencias del mes para el calendario (ítems MyMonthAbsenceDto). year y month juntos, un parámetro repetido o un year fuera de rango → 422 SSVCOM0001. absences caído → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MyAbsencesQueryDto,
        response: {
          description: "Ausencias del mes o solicitudes del año.",
          list: [MyAbsenceRequestDto, MyMonthAbsenceDto],
        },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.absences(request, reply),
  );

  app.get(
    "/me/punctuality",
    { preHandler: [authenticate, requirePermission("self_service:read")] },
    (request, reply) => controller.punctuality(request, reply),
  );

  app.get(
    "/me/team-status",
    { preHandler: [authenticate, requirePermission("team:read")] },
    (request, reply) => controller.teamStatus(request, reply),
  );
};
