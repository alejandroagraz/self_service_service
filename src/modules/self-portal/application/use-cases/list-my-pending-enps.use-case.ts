import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { MyPendingEnpsDto } from "../dtos/self-portal-enps.dto";
import type { IEnpsClient } from "../ports/enps-client.port";
import type { IPeopleClient } from "../ports/people-client.port";

/**
 * `GET /me/enps` (GAP-048, Lote 4.6B, contrato compartido 4): encuestas eNPS que el empleado
 * autenticado puede responder hoy.
 *
 * El `employeeId` se resuelve SIEMPRE vía people (`/employees/me`, patrón de todas las rutas `/me`) y
 * viaja a talent en cabecera (C-69). talent decide la elegibilidad: si el empleado no está `ACTIVE` en
 * su read-model (404 del canal) la lista es vacía, nunca un error. Sin escritura ni eventos.
 */
@injectable()
export class ListMyPendingEnpsUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.EnpsClient) private readonly enps: IEnpsClient,
  ) {}

  async execute(tenantId: string, userBearerToken: string): Promise<MyPendingEnpsDto> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const pending = await this.enps.listPending({ tenantId, employeeId: profile.employeeId });
    if (!pending.eligible) {
      return { campaigns: [] };
    }
    return {
      campaigns: pending.campaigns.map((campaign) => ({
        id: campaign.id,
        title: campaign.title,
        startsOn: campaign.startsOn,
        endsOn: campaign.endsOn,
      })),
    };
  }
}
