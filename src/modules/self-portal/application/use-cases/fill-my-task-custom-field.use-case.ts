import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { CompletedMyTaskDto } from "../dtos/self-portal-tasks.dto";
import type { IPeopleClient } from "../ports/people-client.port";
import type {
  IPeopleInternalClient,
  SelfTaskCustomFieldValue,
} from "../ports/people-internal-client.port";

export interface FillMyTaskCustomFieldInput {
  readonly tenantId: string;
  readonly userBearerToken: string;
  readonly taskId: string;
  /** Ya validado por el DTO (nunca `null`). No se registra. */
  readonly value: SelfTaskCustomFieldValue;
}

/**
 * Compone `PUT /me/tasks/:taskId/custom-field` (Lote 8.5B, brief común § 4.3): el empleado rellena el
 * campo personalizado de su propia ficha que pide una tarea `FILL_FIELD` y, con ello, la completa.
 *
 * Molde `CompleteMyTaskUseCase`: el `employeeId` se resuelve SIEMPRE vía people con el token del
 * usuario (`/employees/me`); nunca del cliente. people (`internal/self-tasks/:taskId/custom-field`,
 * clave de ESCRITURA, un solo intento) revalida bajo bloqueo que la tarea es `FILL_FIELD`, está
 * abierta y liberada, y que el empleado es su sujeto con hueco `SUBJECT` abierto (si no → 404
 * `PPLPRC0002` sin distinguir); que la definición sigue apta (si no → 409 `PPLPRC0012`) y que el valor
 * casa con su tipo (si no → 422 `PPLCFD0007`). Escribe el valor y completa la tarea en la misma
 * transacción. Sus rechazos llegan propagados con su código.
 */
@injectable()
export class FillMyTaskCustomFieldUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.PeopleInternalClient) private readonly peopleInternal: IPeopleInternalClient,
  ) {}

  async execute(input: FillMyTaskCustomFieldInput): Promise<CompletedMyTaskDto> {
    const profile = await this.people.getMyProfile(input.userBearerToken);
    const result = await this.peopleInternal.fillSelfTaskCustomField(
      input.tenantId,
      profile.employeeId,
      input.taskId,
      input.value,
    );
    return {
      taskId: result.taskId,
      status: result.status,
      instanceStatus: result.instanceStatus,
    };
  }
}
