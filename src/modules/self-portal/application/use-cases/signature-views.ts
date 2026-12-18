import type {
  MySignatureDto,
  MySignaturesPageDto,
  StepUpChallengeDto,
} from "../dtos/self-portal-signatures.dto";
import type {
  MySignature,
  MySignaturesPage,
  SignatureCaller,
  StepUpChallenge,
} from "../ports/documents-client.port";
import type { IPeopleClient } from "../ports/people-client.port";

/**
 * Firma electrónica del portal (Lote 8.4A, brief común § 2.6): contexto de la petición, resolución
 * del llamador y vistas (del modelo del puerto, con `Date`, a los DTO snake_case con ISO 8601 UTC).
 * Funciones puras salvo `resolveSignatureCaller`, que consulta el perfil en people.
 */

/**
 * Lo que el controller extrae de la petición verificada: tenant y usuario del PRINCIPAL, token para
 * resolver el perfil en people e IP/UA del navegador ya saneados (C-8; `null` = no se envían).
 */
export interface SignaturePortalContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly userBearerToken: string;
  readonly clientIp: string | null;
  readonly clientUserAgent: string | null;
}

/** `employeeId` SIEMPRE del perfil de people (C10); `userId` SIEMPRE de la sesión verificada. */
export const resolveSignatureCaller = async (
  people: IPeopleClient,
  context: SignaturePortalContext,
): Promise<SignatureCaller> => {
  const profile = await people.getMyProfile(context.userBearerToken);
  return {
    tenantId: context.tenantId,
    employeeId: profile.employeeId,
    userId: context.userId,
    clientIp: context.clientIp,
    clientUserAgent: context.clientUserAgent,
  };
};

const isoOrNull = (instant: Date | null): string | null =>
  instant === null ? null : instant.toISOString();

export const toMySignatureView = (signature: MySignature): MySignatureDto => ({
  signer_id: signature.signerId,
  request_id: signature.requestId,
  title: signature.title,
  message: signature.message,
  role: signature.role,
  status: signature.status,
  request_status: signature.requestStatus,
  routing: signature.routing,
  routing_order: signature.routingOrder,
  expires_at: signature.expiresAt.toISOString(),
  viewed_at: isoOrNull(signature.viewedAt),
  acted_at: isoOrNull(signature.actedAt),
  decline_reason_code: signature.declineReasonCode,
  created_at: signature.createdAt.toISOString(),
  completed_at: isoOrNull(signature.completedAt),
});

export const toMySignaturesPageView = (page: MySignaturesPage): MySignaturesPageDto => ({
  items: page.items.map(toMySignatureView),
  next_cursor: page.nextCursor,
});

export const toStepUpChallengeView = (challenge: StepUpChallenge): StepUpChallengeDto => ({
  challenge_id: challenge.challengeId,
  method: challenge.method,
  expires_at: challenge.expiresAt.toISOString(),
});
