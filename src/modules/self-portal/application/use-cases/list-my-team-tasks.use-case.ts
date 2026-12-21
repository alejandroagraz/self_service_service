import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { MyTeamTasksViewDto } from "../dtos/self-portal-tasks.dto";
import type { IPeopleClient } from "../ports/people-client.port";
import type { IPeopleInternalClient } from "../ports/people-internal-client.port";

/**
 * Compone `GET /me/team-tasks` (Lote 8.5A, brief común § 4.3, vista «Mi equipo»): avance de los
 * procesos de los reportes directos `ACTIVE` del supervisor autenticado.
 *
 * El acceso lo controla el preHandler `team:read` de la ruta (403 sin él). El `managerEmployeeId` es el
 * propio empleado resuelto vía people con el token del usuario (`/employees/me`), nunca un parámetro
 * del cliente; people (`internal/team-tasks`, clave de LECTURA) aplica la visibilidad de § 3.4
 * (offboarding solo desde la liberación de la primera tarea con hueco `MANAGER`, sin títulos ajenos).
 */
@injectable()
export class ListMyTeamTasksUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.PeopleInternalClient) private readonly peopleInternal: IPeopleInternalClient,
  ) {}

  async execute(tenantId: string, userBearerToken: string): Promise<MyTeamTasksViewDto> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const members = await this.peopleInternal.getTeamTasks(tenantId, profile.employeeId);
    return {
      members: members.map((member) => ({
        employeeId: member.employeeId,
        firstName: member.firstName,
        lastName: member.lastName,
        processes: member.processes.map((item) => ({
          instanceId: item.instanceId,
          kind: item.kind,
          progressPercent: item.progressPercent,
          overdueTasks: item.overdueTasks,
          nextDueOn: item.nextDueOn,
        })),
      })),
    };
  }
}
