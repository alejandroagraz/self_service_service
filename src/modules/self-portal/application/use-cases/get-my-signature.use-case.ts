import { inject, injectable } from "tsyringe";

import type { MySignatureDto } from "../dtos/self-portal-signatures.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import {
  resolveSignatureCaller,
  toMySignatureView,
  type SignaturePortalContext,
} from "./signature-views";

/**
 * `GET /me/signatures/:signerId` (Lote 8.4A, § 2.6): detalle de mi participación. Clave de LECTURA.
 * Ajena (otro empleado u otro usuario) o inexistente → 404 `DOCSIG0004` sin distinguir.
 */
@injectable()
export class GetMySignatureUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(context: SignaturePortalContext, signerId: string): Promise<MySignatureDto> {
    const caller = await resolveSignatureCaller(this.people, context);
    return toMySignatureView(await this.documents.getMySignature(caller, signerId));
  }
}
