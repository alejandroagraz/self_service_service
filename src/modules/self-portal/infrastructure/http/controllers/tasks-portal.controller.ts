/**
 * Controller HTTP de las tareas de procesos del portal (Lote 8.5A, brief común § 4.3). Delgado
 * (rulebook §7.1): valida params/query/cuerpo, invoca el caso de uso y arma el `ResponseDto`.
 *
 * El `tenantId` sale SIEMPRE del principal verificado y el empleado lo resuelve people con el token del
 * usuario: ningún `employeeId` ni `managerEmployeeId` se acepta del cliente (parámetro de query o campo
 * del cuerpo no declarado → 422 `SSVCOM0001` sin llamar a people). El Bearer solo se reenvía a people
 * (`/employees/me`).
 *
 * Las lecturas llevan `Cache-Control: private, no-store` (nombres del sujeto y del equipo). Nada de
 * este controller registra títulos, descripciones, la nota ni el valor del campo (Lote 8.5B).
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { inject, singleton } from "tsyringe";

import { ok } from "../../../../../shared/application/response.dto";
import { fail } from "../../../../../shared/errors/app-error";
import {
  bearerOf,
  principalOf,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import { validateDto } from "../../../../../shared/infrastructure/http/validate-dto";
import {
  CompleteMyTaskRequestDto,
  FillMyTaskCustomFieldRequestDto,
  MyTaskParamsDto,
} from "../../../application/dtos/self-portal-tasks.dto";
import { CompleteMyTaskUseCase } from "../../../application/use-cases/complete-my-task.use-case";
import { FillMyTaskCustomFieldUseCase } from "../../../application/use-cases/fill-my-task-custom-field.use-case";
import { ListMyTasksUseCase } from "../../../application/use-cases/list-my-tasks.use-case";
import { ListMyTeamTasksUseCase } from "../../../application/use-cases/list-my-team-tasks.use-case";

const NO_STORE = "private, no-store";

/** Ninguna ruta admite query: el empleado (o el supervisor) lo determina el servidor. */
const rejectQuery = (request: FastifyRequest): void => {
  const extraneous = Object.keys((request.query ?? {}) as object);
  if (extraneous.length > 0) {
    throw fail(
      "VALIDATION_FAILED",
      extraneous.map((field) => ({
        field,
        issue: "Parámetro no admitido: el empleado lo determina el servidor.",
      })),
    );
  }
};

@singleton()
export class TasksPortalController {
  constructor(
    @inject(ListMyTasksUseCase) private readonly listMyTasks: ListMyTasksUseCase,
    @inject(CompleteMyTaskUseCase) private readonly completeMyTask: CompleteMyTaskUseCase,
    @inject(ListMyTeamTasksUseCase) private readonly listMyTeamTasks: ListMyTeamTasksUseCase,
    @inject(FillMyTaskCustomFieldUseCase)
    private readonly fillMyTaskCustomField: FillMyTaskCustomFieldUseCase,
  ) {}

  async myTasks(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    rejectQuery(request);
    const data = await this.listMyTasks.execute(principal.tenantId, bearerOf(request));
    return reply.status(200).header("cache-control", NO_STORE).send(ok(data, "Tareas obtenidas."));
  }

  async complete(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const { taskId } = validateDto(MyTaskParamsDto, request.params ?? {});
    rejectQuery(request);
    const dto = validateDto(CompleteMyTaskRequestDto, request.body ?? {});
    const note = typeof dto.note === "string" && dto.note.length > 0 ? dto.note : null;
    const data = await this.completeMyTask.execute({
      tenantId: principal.tenantId,
      userBearerToken: bearerOf(request),
      taskId: taskId.toLowerCase(),
      note,
    });
    return reply.status(200).send(ok(data, "Tarea completada."));
  }

  /** Lote 8.5B: el valor se valida (sin `null`) y viaja a people; nunca se registra. */
  async fillCustomField(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const { taskId } = validateDto(MyTaskParamsDto, request.params ?? {});
    rejectQuery(request);
    const dto = validateDto(FillMyTaskCustomFieldRequestDto, request.body ?? {});
    const data = await this.fillMyTaskCustomField.execute({
      tenantId: principal.tenantId,
      userBearerToken: bearerOf(request),
      taskId: taskId.toLowerCase(),
      value: dto.value,
    });
    return reply.status(200).send(ok(data, "Campo guardado y tarea completada."));
  }

  async myTeamTasks(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    rejectQuery(request);
    const data = await this.listMyTeamTasks.execute(principal.tenantId, bearerOf(request));
    return reply
      .status(200)
      .header("cache-control", NO_STORE)
      .send(ok(data, "Procesos del equipo obtenidos."));
  }
}
