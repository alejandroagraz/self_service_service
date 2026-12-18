import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { EmployeeDeliveriesQuery, IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import { toMyDeliveryView, type MyDeliveriesView } from "./delivery-views";

/**
 * `GET /me/deliveries` (Lote 8.3B, brief común § 7): documentos recibidos por distribución del
 * empleado autenticado. El `employeeId` sale del perfil de people (pass-through, C10), nunca del
 * cliente; documents (clave de LECTURA, D-8.3-9) solo devuelve las entregas visibles de ese empleado.
 */
@injectable()
export class ListMyDeliveriesUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    tenantId: string,
    userBearerToken: string,
    query: EmployeeDeliveriesQuery,
  ): Promise<MyDeliveriesView> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const page = await this.documents.listEmployeeDeliveries(
      { tenantId, employeeId: profile.employeeId },
      query,
    );
    return { items: page.items.map(toMyDeliveryView), meta: page.meta };
  }
}
