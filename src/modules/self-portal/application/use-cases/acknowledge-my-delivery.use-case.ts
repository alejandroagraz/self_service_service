import { inject, injectable } from "tsyringe";

import type { MyDeliveryStateDto } from "../dtos/self-portal-deliveries.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import { toMyDeliveryStateView } from "./delivery-views";

/**
 * `POST /me/deliveries/:deliveryId/acknowledge` (Lote 8.3B): «He leído y acepto». El acuse NO es una
 * firma electrónica (D-8.3-13). Clave de ESCRITURA de documents (D-8.3-9), idempotente en documents.
 * Exige que la entrega pida acuse y que ya se abriera (si no, 409 `SSVDOC0004`).
 */
@injectable()
export class AcknowledgeMyDeliveryUseCase {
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
    const state = await this.documents.acknowledgeDelivery(
      { tenantId, employeeId: profile.employeeId },
      deliveryId,
    );
    return toMyDeliveryStateView(state);
  }
}
