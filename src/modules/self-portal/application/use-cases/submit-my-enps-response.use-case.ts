import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { SubmittedEnpsResponseDto } from "../dtos/self-portal-enps.dto";
import type { IEnpsClient } from "../ports/enps-client.port";
import type { IPeopleClient } from "../ports/people-client.port";

export interface SubmitMyEnpsResponseCommand {
  readonly tenantId: string;
  readonly userBearerToken: string;
  /** Ya validado como UUID y en minúsculas. */
  readonly campaignId: string;
  /** Entero 0–10. */
  readonly score: number;
  /** Ya recortado; `null` = sin comentario. */
  readonly comment: string | null;
}

/**
 * `POST /me/enps/:campaignId` (GAP-048, Lote 4.6B, contrato compartido 4): el empleado responde una
 * encuesta eNPS de forma anónima.
 *
 * El `employeeId` sale del perfil de people (nunca del cliente) y viaja a talent en `x-employee-id`
 * (C-69). talent registra la participación y la respuesta por separado (D-5) y es el único que decide:
 * 409 «ya respondiste», 404 (campaña inexistente o empleado no `ACTIVE`), 422 (no abierta o fuera de
 * plazo). UN solo envío, sin reintento (C-73). El BFF no persiste nada ni emite eventos (ningún
 * evento por respuesta) y no registra el empleado, la puntuación ni el comentario.
 */
@injectable()
export class SubmitMyEnpsResponseUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.EnpsClient) private readonly enps: IEnpsClient,
  ) {}

  async execute(command: SubmitMyEnpsResponseCommand): Promise<SubmittedEnpsResponseDto> {
    const profile = await this.people.getMyProfile(command.userBearerToken);
    await this.enps.submitResponse(
      { tenantId: command.tenantId, employeeId: profile.employeeId },
      command.campaignId,
      { score: command.score, comment: command.comment },
    );
    return { submitted: true };
  }
}
