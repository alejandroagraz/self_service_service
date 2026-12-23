/**
 * Rutas de tareas de procesos del portal (Lote 8.5A, brief común § 4.3), bajo el prefijo
 * `/api/v1/self-service` (aplicado en `app.ts`). Expuestas por Traefik, de cara al usuario autenticado:
 *   - `GET /me/tasks` (`self_service:read`): «Mis tareas», tareas liberadas donde el empleado resuelve.
 *   - `POST /me/tasks/:taskId/complete` (`self_service:read`, como las acciones del empleado sobre lo
 *     que le llega —entregas, firmas—): completa una tarea propia con nota opcional.
 *   - `PUT /me/tasks/:taskId/custom-field` (`self_service:read`, Lote 8.5B): rellena el campo de la
 *     propia ficha que pide una tarea `FILL_FIELD` y la completa. Limitador de acción por usuario
 *     (`TASK_FIELD_FILLS_PER_MINUTE`), además del general del portal (MD-11) y del global por IP.
 *   - `GET /me/team-tasks` (`team:read`): «Mi equipo», avance de los procesos de los reportes directos.
 *
 * El empleado lo resuelve el servidor (people, token del usuario); people decide visibilidad y permisos
 * finos y sus rechazos 404/409/422 se propagan con su código `PPL…`. Todas declaran `schema`
 * (DEC-16 = A); el `schema` NO valida: class-validator sigue siendo el validador.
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
  CompletedMyTaskDto,
  CompleteMyTaskRequestDto,
  FillMyTaskCustomFieldRequestDto,
  MyTaskParamsDto,
  MyTasksViewDto,
  MyTeamTasksViewDto,
} from "../../../application/dtos/self-portal-tasks.dto";
import { TasksPortalController } from "../controllers/tasks-portal.controller";

const READ_PERMISSION = "self_service:read";
const TEAM_PERMISSION = "team:read";
const TAG = "Portal del colaborador";

const BODY_ERRORS = ["MALFORMED_REQUEST", "UNSUPPORTED_MEDIA_TYPE", "PAYLOAD_TOO_LARGE"] as const;

/** Lote 8.5B (§ 4.3): rellenados de campo de tarea por usuario y minuto. */
export const TASK_FIELD_FILLS_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

export const registerTasksPortalRoutes = (app: FastifyInstance): void => {
  const controller = container.resolve(TasksPortalController);
  const fieldFillLimiter = userRateLimit(app, {
    name: "task-field-fill",
    max: TASK_FIELD_FILLS_PER_MINUTE,
    timeWindowMs: ONE_MINUTE_MS,
  });

  app.get(
    "/me/tasks",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyProcessTasks",
        summary:
          "Tareas de procesos (onboarding, offboarding, personalizados) del empleado autenticado.",
        description:
          "Lote 8.5A: tareas LIBERADAS (release_on ≤ hoy, Caracas) donde el empleado resuelve un hueco (sujeto, supervisor, empleado o pool), agrupadas por proceso; las resuelve people (canal interno self-tasks), única autoridad de visibilidad (el sujeto nunca ve un offboarding). El empleado se resuelve en people con el token del usuario: sin ficha vinculada → 404 SSVSLF0001. Sin parámetros: cualquiera (p. ej. employeeId) → 422 SSVCOM0001. people caído o con una respuesta fuera de contrato → 503 SSVSLF0002. Cache-Control: private, no-store.",
        tags: [TAG],
        permission: READ_PERMISSION,
        response: { description: "Tareas propias agrupadas por proceso.", data: MyTasksViewDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.myTasks(request, reply),
  );

  app.post(
    "/me/tasks/:taskId/complete",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION)],
      schema: routeSchema({
        operationId: "completeMyProcessTask",
        summary: "Completa una tarea de proceso del empleado autenticado.",
        description:
          "note opcional (texto plano, se recorta; vacía o null = sin nota; ≤ 500; sin caracteres de control salvo saltos de línea). Un employeeId en el cuerpo, cualquier campo no declarado o un parámetro de query → 422 SSVCOM0001; los mensajes no repiten el valor. people revalida que el empleado resuelve un hueco abierto de la tarea liberada: si no (o no existe) → 404 PPLPRC0002 sin distinguirlos; si la tarea ya no admite la acción → 409 PPLPRC0008. Otros rechazos 404/409/422 de dominio de people se propagan con su mismo código y status. Con regla ALL, status puede seguir OPEN. UN solo envío a people, sin reintento: timeout o caída → 503 SSVSLF0002.",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyTaskParamsDto,
        body: CompleteMyTaskRequestDto,
        response: { description: "Resultado de la acción.", data: CompletedMyTaskDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          ...BODY_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "PROCESS_TASK_NOT_FOUND",
          "PROCESS_TASK_INVALID_TRANSITION",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.complete(request, reply),
  );

  app.put(
    "/me/tasks/:taskId/custom-field",
    {
      preHandler: [authenticate, requirePermission(READ_PERMISSION), fieldFillLimiter],
      schema: routeSchema({
        operationId: "fillMyProcessTaskCustomField",
        summary:
          "Rellena el campo personalizado de la propia ficha que pide una tarea FILL_FIELD y la completa.",
        description:
          "Lote 8.5B. Cuerpo { value } (texto, número, booleano o lista de valores de opción según el type del customField de la tarea en GET /me/tasks). value null o ausente, un employeeId en el cuerpo, cualquier campo no declarado o un parámetro de query → 422 SSVCOM0001 sin llamar a people; los mensajes no repiten el valor. people revalida bajo bloqueo que la tarea es FILL_FIELD, está abierta y liberada y que el empleado es su sujeto: si no (o no existe) → 404 PPLPRC0002 sin distinguir; definición archivada o ya no apta para el portal → 409 PPLPRC0012; valor que no casa con el tipo, las opciones o required → 422 PPLCFD0007. Otros rechazos 404/409/422 de dominio de people se propagan con su mismo código y status. Escribe el valor y completa la tarea en la misma transacción. Límite propio de 30 por usuario y minuto (429 SSVCOM0007), además del general del portal. UN solo envío a people, sin reintento: timeout o caída → 503 SSVSLF0002. El valor nunca se registra.",
        tags: [TAG],
        permission: READ_PERMISSION,
        params: MyTaskParamsDto,
        body: FillMyTaskCustomFieldRequestDto,
        response: { description: "Resultado de la acción.", data: CompletedMyTaskDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          ...BODY_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "PROCESS_TASK_NOT_FOUND",
          "PROCESS_TASK_FIELD_NOT_ELIGIBLE",
          "PROCESS_TASK_FIELD_VALUE_REQUIRED",
          "PROCESS_TASK_FIELD_VALUE_INVALID",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.fillCustomField(request, reply),
  );

  app.get(
    "/me/team-tasks",
    {
      preHandler: [authenticate, requirePermission(TEAM_PERMISSION)],
      schema: routeSchema({
        operationId: "listMyTeamProcessTasks",
        summary: "Avance de los procesos de los reportes directos del supervisor autenticado.",
        description:
          "Lote 8.5A, vista «Mi equipo» (permiso team:read; sin él → 403 SSVCOM0003). Por reporte directo ACTIVE: procesos con avance %, tareas vencidas y próximo vencimiento; offboarding solo desde la liberación de la primera tarea con hueco de supervisor; sin títulos de tareas ajenas. Lo decide people (canal interno team-tasks). El supervisor se resuelve en people con el token del usuario: sin ficha vinculada → 404 SSVSLF0001. Sin parámetros: cualquiera (p. ej. managerEmployeeId) → 422 SSVCOM0001. people caído o fuera de contrato → 503 SSVSLF0002. Cache-Control: private, no-store.",
        tags: [TAG],
        permission: TEAM_PERMISSION,
        response: { description: "Procesos del equipo.", data: MyTeamTasksViewDto },
        errors: [
          ...AUTHENTICATED_ROUTE_ERRORS,
          "VALIDATION_FAILED",
          "SELF_PROFILE_NOT_LINKED",
          "SELF_UPSTREAM_UNAVAILABLE",
        ],
      }),
    },
    (request, reply) => controller.myTeamTasks(request, reply),
  );
};
