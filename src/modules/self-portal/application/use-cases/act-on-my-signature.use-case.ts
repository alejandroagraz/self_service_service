import { inject, injectable } from "tsyringe";

import type { MySignatureDto } from "../dtos/self-portal-signatures.dto";
import { TOKENS } from "../../../../shared/container/tokens";
import type {
  ApproveInput,
  DeclineInput,
  IDocumentsClient,
  SignInput,
} from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";
import {
  resolveSignatureCaller,
  toMySignatureView,
  type SignaturePortalContext,
} from "./signature-views";

/** Acción terminal del firmante sobre su participación. */
export type SignatureAction =
  | { readonly kind: "sign"; readonly input: SignInput }
  | { readonly kind: "approve"; readonly input: ApproveInput }
  | { readonly kind: "decline"; readonly input: DeclineInput };

/**
 * `POST /me/signatures/:signerId/sign | approve | decline` (Lote 8.4A, § 2.3): `sign` y `approve`
 * llevan el reto y el código del step-up (documents los verifica en identity); `decline` no lleva
 * step-up. Clave de ESCRITURA y UN solo intento: el código se consume en identity y documents es
 * idempotente por estado (O-8.4-1), así que un reintento ciego no aporta nada.
 *
 * El nombre tecleado, el comentario y el código NO se registran en ningún log.
 */
@injectable()
export class ActOnMySignatureUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
  ) {}

  async execute(
    context: SignaturePortalContext,
    signerId: string,
    action: SignatureAction,
  ): Promise<MySignatureDto> {
    const caller = await resolveSignatureCaller(this.people, context);
    switch (action.kind) {
      case "sign":
        return toMySignatureView(
          await this.documents.signMySignature(caller, signerId, action.input),
        );
      case "approve":
        return toMySignatureView(
          await this.documents.approveMySignature(caller, signerId, action.input),
        );
      case "decline":
        return toMySignatureView(
          await this.documents.declineMySignature(caller, signerId, action.input),
        );
    }
  }
}
