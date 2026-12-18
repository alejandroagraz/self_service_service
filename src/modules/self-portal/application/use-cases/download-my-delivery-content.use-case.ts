import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { DocumentContentStream, IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";

/**
 * `GET /me/deliveries/:deliveryId/content` (Lote 8.3B): contenido en stream de una entrega propia, con
 * la clave de LECTURA (D-8.3-9). documents responde 409 si aún no se abrió (C2-10) → 409 `SSVDOC0003`;
 * ajena, inexistente o no visible → 404 `SSVDOC0002`.
 */
@injectable()
export class DownloadMyDeliveryContentUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    tenantId: string,
    userBearerToken: string,
    deliveryId: string,
  ): Promise<DocumentContentStream> {
    const profile = await this.people.getMyProfile(userBearerToken);
    return this.documents.openDeliveryContent(
      { tenantId, employeeId: profile.employeeId },
      deliveryId,
    );
  }
}
