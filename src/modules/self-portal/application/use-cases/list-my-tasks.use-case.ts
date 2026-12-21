import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { MyTasksViewDto } from "../dtos/self-portal-tasks.dto";
import type { IPeopleClient } from "../ports/people-client.port";
import type { IPeopleInternalClient } from "../ports/people-internal-client.port";

/**
 * Compone `GET /me/tasks` (Lote 8.5A, brief común § 4.3): tareas LIBERADAS de procesos donde el
 * empleado autenticado resuelve algún hueco (sujeto, supervisor, empleado o pool), agrupadas por
 * proceso.
 *
 * Molde `GetMyCustomFieldsUseCase`: el `employeeId` se resuelve SIEMPRE vía people (pass-through del
 * token, `/employees/me`), nunca de un parámetro del cliente; sin ficha vinculada → 404 `SSVSLF0001`.
 * Después, people (canal de confianza, clave de LECTURA, `internal/self-tasks`) decide qué ve: la
 * visibilidad de § 3.4 (p. ej. el sujeto nunca ve un offboarding) es solo de people.
 */
@injectable()
export class ListMyTasksUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.PeopleInternalClient) private readonly peopleInternal: IPeopleInternalClient,
  ) {}

  async execute(tenantId: string, userBearerToken: string): Promise<MyTasksViewDto> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const instances = await this.peopleInternal.getSelfTasks(tenantId, profile.employeeId);
    return {
      instances: instances.map((instance) => ({
        instanceId: instance.instanceId,
        kind: instance.kind,
        subject: {
          employeeId: instance.subject.employeeId,
          firstName: instance.subject.firstName,
          lastName: instance.subject.lastName,
          departmentName: instance.subject.departmentName,
        },
        tasks: instance.tasks.map((task) => ({
          taskId: task.taskId,
          title: task.title,
          description: task.description,
          dueOn: task.dueOn,
          status: task.status,
          slotTypes: [...task.slotTypes],
          completionRule: task.completionRule,
          overdue: task.overdue,
        })),
      })),
    };
  }
}
