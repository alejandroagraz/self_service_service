import { inject, injectable } from "tsyringe";

import type { MyDeliveryStateDto } from "../dtos/self-portal-deliveries.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import { toMyDeliveryStateView } from "./delivery-views";

/**
 * `POST /me/deliveries/:deliveryId/open` (Lote 8.3B, C2-10): marca la entrega como abierta (`read_at`)
 * ANTES de que el portal pida su contenido. Clave de ESCRITURA de documents (D-8.3-9), idempotente en
 * documents. Una entrega ajena, inexistente o no visible → 404 `SSVDOC0002` sin distinguirlas.
 */
@injectable()
export class OpenMyDeliveryUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    tenantId: string,
    userBearerToken: string,
    deliveryId: string,
  ): Promise<MyDeliveryStateDto> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const state = await this.documents.openDelivery(
      { tenantId, employeeId: profile.employeeId },
      deliveryId,
    );
    return toMyDeliveryStateView(state);
  }
}
