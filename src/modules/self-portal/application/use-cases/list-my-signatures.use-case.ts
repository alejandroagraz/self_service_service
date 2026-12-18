import { inject, injectable } from "tsyringe";

import type { MySignaturesPageDto } from "../dtos/self-portal-signatures.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IDocumentsClient, MySignaturesQuery } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import {
  resolveSignatureCaller,
  toMySignaturesPageView,
  type SignaturePortalContext,
} from "./signature-views";

/**
 * `GET /me/signatures?scope=pending|history&cursor` (Lote 8.4A, § 2.6): bandeja de firma del empleado
 * autenticado. Clave de LECTURA de documents; empleado del perfil y usuario de la sesión (C10, C-11).
 */
@injectable()
export class ListMySignaturesUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    context: SignaturePortalContext,
    query: MySignaturesQuery,
  ): Promise<MySignaturesPageDto> {
    const caller = await resolveSignatureCaller(this.people, context);
    return toMySignaturesPageView(await this.documents.listMySignatures(caller, query));
  }
}
