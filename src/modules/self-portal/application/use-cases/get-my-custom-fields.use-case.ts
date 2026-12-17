import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type { MyCustomFieldsViewDto } from "../dtos/self-portal.dto";
import type { IPeopleClient } from "../ports/people-client.port";
import type { IPeopleInternalClient } from "../ports/people-internal-client.port";

/**
 * Compone `GET /me/custom-fields` (Lote 8.1, D-8-10, brief § 4.7): campos personalizados de la PROPIA
 * ficha con `visibility = SELF` y valor, solo lectura.
 *
 * El principal verificado trae `userId`, no `employeeId`: el empleado se resuelve SIEMPRE vía people
 * (pass-through del token, `/employees/me`), igual que el resto de `/me/*`; nunca de un parámetro del
 * cliente. Sin ficha vinculada → 404 `SSVSLF0001` (lo mapea `PeopleClient`). Después se pide a people
 * por el canal de confianza (`internal/self-custom-fields`) la lista ya filtrada y ordenada: el filtro
 * `SELF` y el `displayValue` son de people (única autoridad de visibilidad).
 */
@injectable()
export class GetMyCustomFieldsUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.PeopleInternalClient) private readonly peopleInternal: IPeopleInternalClient,
  ) {}

  async execute(tenantId: string, userBearerToken: string): Promise<MyCustomFieldsViewDto> {
    const profile = await this.people.getMyProfile(userBearerToken);
    const fields = await this.peopleInternal.getSelfCustomFields(tenantId, profile.employeeId);
    return {
      items: fields.map((field) => ({
        key: field.key,
        label: field.label,
        type: field.type,
        value: field.value,
        displayValue: field.displayValue,
      })),
    };
  }
}
