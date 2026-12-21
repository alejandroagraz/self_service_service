import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { CompletedMyTaskDto } from "../dtos/self-portal-tasks.dto";
import type { IPeopleClient } from "../ports/people-client.port";
import type { IPeopleInternalClient } from "../ports/people-internal-client.port";

export interface CompleteMyTaskInput {
  readonly tenantId: string;
  readonly userBearerToken: string;
  readonly taskId: string;
  /** Ya recortada; `null` = sin nota. */
  readonly note: string | null;
}

/**
 * Compone `POST /me/tasks/:taskId/complete` (Lote 8.5A, brief común § 4.3).
 *
 * El `employeeId` se resuelve SIEMPRE vía people con el token del usuario (`/employees/me`); nunca del
 * cliente. people (`internal/self-tasks/:taskId/complete`, clave de ESCRITURA, un solo intento)
 * revalida bajo bloqueo que el empleado resuelve un hueco abierto de la tarea liberada y fija como actor
 * el `user_id` de la ficha. Sus rechazos llegan propagados con su código (404 `PPLPRC0002` si no
 * resuelve o no existe, 409 `PPLPRC0008` si la tarea ya no admite la acción).
 */
@injectable()
export class CompleteMyTaskUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.PeopleInternalClient) private readonly peopleInternal: IPeopleInternalClient,
  ) {}

  async execute(input: CompleteMyTaskInput): Promise<CompletedMyTaskDto> {
    const profile = await this.people.getMyProfile(input.userBearerToken);
    const result = await this.peopleInternal.completeSelfTask(
      input.tenantId,
      profile.employeeId,
      input.taskId,
      input.note,
    );
    return {
      taskId: result.taskId,
      status: result.status,
      instanceStatus: result.instanceStatus,
    };
  }
}
