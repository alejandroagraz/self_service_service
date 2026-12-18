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
 * `POST /me/signatures/:signerId/open` (Lote 8.4A, v2 § 4, precedente de 8.3B): marca `VIEWED` ANTES
 * de pedir el contenido. Clave de ESCRITURA; idempotente en documents (solo la primera vez inserta la
 * evidencia `VIEWED`). La IP y el UA del navegador viajan para esa evidencia (C-8).
 */
@injectable()
export class OpenMySignatureUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(context: SignaturePortalContext, signerId: string): Promise<MySignatureDto> {
    const caller = await resolveSignatureCaller(this.people, context);
    return toMySignatureView(await this.documents.openMySignature(caller, signerId));
  }
}
