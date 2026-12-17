/**
 * Rutas del portal del colaborador (prefijo `/api/v1/self-service`, aplicado en `server.ts`).
 * Expuestas por Traefik y de cara al usuario autenticado. Cada una exige token válido (`authenticate`)
 * y el permiso correspondiente del catálogo de identity:
 *   - lecturas del propio empleado (`/me/profile`, `/me/clock-status`, `/me/payslips`,
 *     `/me/payslips/:payslipId/content`, `/me/celebrations`, `/me/absences`, `/me/punctuality`,
 *     `/me/custom-fields`): `self_service:read`.
 *   - lectura de manager (`/me/team-status`): `team:read` (si falta, el preHandler responde 403).
 *   - escritura (`/me/clock-punch`, `/me/shift-overruns/:sessionId/answer`): `self_service:punch`.
 *
 * La ruta solo declara método, path, hooks y su `schema` de documentación, y delega en el controller
 * resuelto del contenedor. DEC-16 = A: desde el Lote 6.1A (modo estricto) TODAS declaran `schema`
 * (`routeSchema`); el Lote 6.1A completó `/me/payslips`, `/me/celebrations`, `/me/celebrations/greet`
 * (POST y DELETE), `/me/punctuality` y `/me/team-status`. Los errores de sesión, validación, cuerpo,
 * limitador e interno los deriva `routeSchema`; cada ruta declara solo los propios. El `schema` NO
 * valida: class-validator (o la validación a mano del controller) sigue siendo el validador.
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
  CelebrationGreetingStateDto,
  ClockPunchHeadersDto,
  ClockPunchRequestDto,
  ClockPunchResultDto,
  ClockStatusDto,
  EmployeeCelebrationDto,
  EmployeePunctualityDto,
  EmployeeSelfProfileDto,
  GreetCelebrationRequestDto,
  MyAbsenceRequestDto,
  MyAbsencesQueryDto,
  MyCelebrationsQueryDto,
  MyCustomFieldsViewDto,
  MyMonthAbsenceDto,
  MyPayslipSummaryDto,
  MyPunctualityQueryDto,
  MyTeamStatusQueryDto,
  PayslipContentParamsDto,
  ShiftOverrunAnswerParamsDto,
  ShiftOverrunAnswerRequestDto,
  ShiftOverrunAnswerResultDto,
  TeamStatusViewDto,
  UngreetCelebrationQueryDto,
} from "../../../application/dtos/self-portal.dto";
import { SelfPortalController } from "../controllers/self-portal.controller";

const READ_PERMISSION = "self_service:read";
const PUNCH_PERMISSION = "self_service:punch";
const TEAM_PERMISSION = "team:read";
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
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyPayslips",
        summary: "Recibos de pago del empleado autenticado.",
        description:
          "Lista sin paginar (meta.total) de los recibos del propio empleado, tal como los devuelve payroll. El empleado se resuelve en people con el token del usuario (404 SSVSLF0001 si no hay ficha vinculada); people o payroll caídos → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Recibos de pago.", list: [MyPayslipSummaryDto] },
        errors: ["SELF_PROFILE_NOT_LINKED", "SELF_UPSTREAM_UNAVAILABLE"],
      }),
    },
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
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyCelebrations",
        summary:
          "Próximas celebraciones (cumpleaños y aniversarios) del tenant, con su capa social.",
        description:
          "Lista sin paginar (meta.total) de people (canal interno) con las felicitaciones del propio servicio: greetingCount, greetedByMe y hasta 5 greeters. Si la capa social no se puede leer, degrada a sin felicitaciones (no falla). windowDays no entero positivo → 422 SSVCOM0001; people caído → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MyCelebrationsQueryDto,
        response: { description: "Próximas celebraciones.", list: [EmployeeCelebrationDto] },
        errors: ["SELF_UPSTREAM_UNAVAILABLE"],
      }),
    },
    (request, reply) => controller.celebrations(request, reply),
  );

  app.post(
    "/me/celebrations/greet",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "greetCelebration",
        summary: "Felicita una celebración (idempotente por autor y celebración).",
        description:
          "Registra la felicitación del usuario autenticado a la celebración de celebrantEmployeeId en date (fecha de la celebración, no de nacimiento) y devuelve el estado social resultante. Repetirla no duplica. Cuerpo inválido → 422 SSVCOM0001; datos de la felicitación incoherentes → 422 SSVCGR0001; sin ficha vinculada en people → 404 SSVSLF0001; people caído → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        body: GreetCelebrationRequestDto,
        response: {
          description: "Estado social de la celebración.",
          data: CelebrationGreetingStateDto,
        },
        errors: [
          "CELEBRATION_GREETING_INVALID",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.greet(request, reply),
  );

  app.delete(
    "/me/celebrations/greet",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "ungreetCelebration",
        summary: "Retira la felicitación propia de una celebración.",
        description:
          "Borra la felicitación del usuario autenticado a la celebración de celebrantEmployeeId en date y devuelve el estado social resultante (200 aunque no hubiera felicitación). celebrantEmployeeId no UUID o date sin formato AAAA-MM-DD → 422 SSVCOM0001.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: UngreetCelebrationQueryDto,
        response: {
          description: "Estado social de la celebración.",
          data: CelebrationGreetingStateDto,
        },
      }),
    },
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
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "getMyPunctuality",
        summary: "Resumen de puntualidad mensual del empleado autenticado.",
        description:
          "Resumen del mes de time (canal interno) más workedMinutesToday, derivado de las marcaciones propias del día civil VET. month AAAA-MM (sin él, mes corriente VET); con otro formato → 422 SSVCOM0001. Sin ficha vinculada en people → 404 SSVSLF0001; people o time caídos → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        querystring: MyPunctualityQueryDto,
        response: { description: "Puntualidad mensual.", data: EmployeePunctualityDto },
        errors: ["SELF_PROFILE_NOT_LINKED", "SELF_UPSTREAM_UNAVAILABLE"],
      }),
    },
    (request, reply) => controller.punctuality(request, reply),
  );

  app.get(
    "/me/team-status",
    {
      preHandler: [authenticate, requirePermission(TEAM_PERMISSION)],
      schema: routeSchema({
        operationId: "getMyTeamStatus",
        summary: "Estado del equipo del manager autenticado (sin marcar entrada y ausentes).",
        description:
          "Vista de manager (permiso team:read; sin él → 403 SSVCOM0003). date AAAA-MM-DD de calendario real (sin ella, hoy UTC); inválida → 422 SSVCOM0001. Sin ficha vinculada en people → 404 SSVSLF0001; people caído → 503 SSVSLF0002.",
        tags: [TAG],
        permission: TEAM_PERMISSION,
        querystring: MyTeamStatusQueryDto,
        response: { description: "Estado del equipo.", data: TeamStatusViewDto },
        errors: ["SELF_PROFILE_NOT_LINKED", "SELF_UPSTREAM_UNAVAILABLE"],
      }),
    },
    (request, reply) => controller.teamStatus(request, reply),
  );

  app.get(
    "/me/custom-fields",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyCustomFields",
        summary: "Campos personalizados visibles para el empleado autenticado (solo lectura).",
        description:
          "Lote 8.1 (D-8-10): solo las definiciones con visibility = SELF, no archivadas y con valor en la propia ficha, por position; los resuelve people (canal interno self-custom-fields), única autoridad de visibilidad. El empleado se resuelve en people con el token del usuario: sin ficha vinculada → 404 SSVSLF0001. Sin parámetros: cualquiera (p. ej. employeeId) → 422 SSVCOM0001. people caído o con una respuesta fuera de contrato → 503 SSVSLF0002. Cache-Control: private, no-store.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Campos personalizados propios.", data: MyCustomFieldsViewDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.customFields(request, reply),
  );
};
