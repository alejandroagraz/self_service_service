import { inject, injectable } from "tsyringe";

import type { StepUpChallengeDto } from "../dtos/self-portal-signatures.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IDocumentsClient } from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import {
  resolveSignatureCaller,
  toStepUpChallengeView,
  type SignaturePortalContext,
} from "./signature-views";

/**
 * `POST /me/signatures/:signerId/step-up` (Lote 8.4A, § 2.3): documents abre en identity un reto ligado
 * a ESTE usuario y a esta firma (`binding`) y responde 201 `{ challenge_id, method, expires_at }`.
 * Clave de ESCRITURA y UN solo intento: cada reto consume cupo (5/15 min en identity, ≤ 10 por firmante).
 */
@injectable()
export class StartMySignatureStepUpUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(context: SignaturePortalContext, signerId: string): Promise<StepUpChallengeDto> {
    const caller = await resolveSignatureCaller(this.people, context);
    return toStepUpChallengeView(await this.documents.startMySignatureStepUp(caller, signerId));
  }
}
