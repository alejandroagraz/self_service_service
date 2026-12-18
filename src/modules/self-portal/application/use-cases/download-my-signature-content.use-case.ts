import { inject, injectable } from "tsyringe";

import { TOKENS } from "../../../../shared/container/tokens";
import type {
  DocumentContentStream,
  IDocumentsClient,
  SignatureContentVariant,
} from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import { resolveSignatureCaller, type SignaturePortalContext } from "./signature-views";

/**
 * `GET /me/signatures/:signerId/content` (versión congelada; 409 `DOCSIG0012` si no se abrió) y
 * `GET /me/signatures/:signerId/final/content` (PDF sellado; solo con la solicitud COMPLETED) (Lote
 * 8.4A, § 2.6). Clave de LECTURA; en stream con los mismos plazos y cortes que las entregas (A7, MD-4).
 */
@injectable()
export class DownloadMySignatureContentUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    context: SignaturePortalContext,
    signerId: string,
    variant: SignatureContentVariant,
  ): Promise<DocumentContentStream> {
    const caller = await resolveSignatureCaller(this.people, context);
    return this.documents.openMySignatureContent(caller, signerId, variant);
  }
}
