/**
 * Controller HTTP de la firma electrónica del portal (Lote 8.4A, brief común § 2.6). Delgado (rulebook
 * §7.1): valida query/params/cuerpo, arma el contexto de la petición e invoca el caso de uso.
 *
 * Identidad (C-11): el `tenantId` y el `userId` (`x-user-id`) salen SIEMPRE del principal verificado y
 * el `employeeId` del perfil de people; ningún parámetro, cabecera ni campo del cliente los fija.
 * `open` y `step-up` no llevan cuerpo: cualquier campo → 422 `SSVCOM0001` sin llamar a ningún hermano.
 *
 * IP y UA del navegador (C-8): `x-client-ip` = `request.ip` (resuelta por `trustProxy` con la lista de
 * proxies de confianza) solo si `net.isIP` la reconoce; `x-client-ua` = cabecera `user-agent` recortada
 * a 256 caracteres, y se omite si está vacía, mal formada o con caracteres de control. Una cabecera
 * omitida es un NULL en la evidencia; nunca se rechaza la petición por ello.
 *
 * Nunca se registran título, mensaje, nombre tecleado, comentario ni código OTP.
 */
import { isIP } from "node:net";

import type { FastifyReply, FastifyRequest } from "fastify";
import { inject, singleton } from "tsyringe";

import { created, ok } from "../../../../../shared/application/response.dto";
import { fail } from "../../../../../shared/errors/app-error";
import {
  bearerOf,
  principalOf,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import { validateDto } from "../../../../../shared/infrastructure/http/validate-dto";
import {
  ApproveMySignatureRequestDto,
  DeclineMySignatureRequestDto,
  isWellFormedText,
  MySignatureParamsDto,
  MySignaturesQueryDto,
  SignMySignatureRequestDto,
} from "../../../application/dtos/self-portal-signatures.dto";
import type { SignatureContentVariant } from "../../../application/ports/documents-client.port";
import { ActOnMySignatureUseCase } from "../../../application/use-cases/act-on-my-signature.use-case";
import { DownloadMySignatureContentUseCase } from "../../../application/use-cases/download-my-signature-content.use-case";
import { GetMySignatureUseCase } from "../../../application/use-cases/get-my-signature.use-case";
import { ListMySignaturesUseCase } from "../../../application/use-cases/list-my-signatures.use-case";
import { OpenMySignatureUseCase } from "../../../application/use-cases/open-my-signature.use-case";
import type { SignaturePortalContext } from "../../../application/use-cases/signature-views";
import { StartMySignatureStepUpUseCase } from "../../../application/use-cases/start-my-signature-step-up.use-case";
import { rejectQueryParams, sendDocumentContent } from "./document-content-reply";

/** Largo máximo del UA que se reenvía (columna `user_agent` varchar(256) de la evidencia). */
export const CLIENT_UA_MAX_LENGTH = 256;
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * IP del navegador para la evidencia (C-8): solo una IPv4/IPv6 válida. Una IPv6 con zona (`%`, p. ej.
 * `fe80::1%eth0`) no viaja aunque `net.isIP` la acepte (guardian B-8): la zona es local al host y
 * documents la guardaría en una columna `inet` que no la admite.
 */
export const clientIpOf = (request: Pick<FastifyRequest, "ip">): string | null => {
  const ip = request.ip;
  return typeof ip === "string" && !ip.includes("%") && isIP(ip) !== 0 ? ip : null;
};

/** UA del navegador para la evidencia (C-8): ≤ 256, bien formado y sin controles; si no, `null`. */
export const clientUserAgentOf = (request: FastifyRequest): string | null => {
  const raw = request.headers["user-agent"];
  if (typeof raw !== "string") {
    return null;
  }
  const ua = raw.trim().slice(0, CLIENT_UA_MAX_LENGTH);
  if (ua.length === 0 || CONTROL_CHARACTER.test(ua) || !isWellFormedText(ua)) {
    return null;
  }
  return ua;
};

/** Acciones sin cuerpo (`open`, `step-up`): se admite ausente, `null` o `{}`; cualquier otra cosa → 422. */
const rejectBody = (request: FastifyRequest): void => {
  const body: unknown = request.body;
  if (body === undefined || body === null) {
    return;
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    const fields = Object.keys(body);
    if (fields.length === 0) {
      return;
    }
    throw fail(
      "VALIDATION_FAILED",
      fields.map((field) => ({
        field,
        issue: "Campo no admitido: la firma, el empleado y el usuario los determina el servidor.",
      })),
    );
  }
  throw fail("VALIDATION_FAILED", [{ field: "body", issue: "Esta acción no lleva cuerpo." }]);
};

/** Id del firmante (uuid en minúsculas), sin query. */
const signerIdOf = (request: FastifyRequest): string => {
  const { signerId } = validateDto(MySignatureParamsDto, request.params ?? {});
  rejectQueryParams(request);
  return signerId.toLowerCase();
};

const contextOf = (request: FastifyRequest): SignaturePortalContext => {
  const principal = principalOf(request);
  return {
    tenantId: principal.tenantId,
    userId: principal.userId,
    userBearerToken: bearerOf(request),
    clientIp: clientIpOf(request),
    clientUserAgent: clientUserAgentOf(request),
  };
};

@singleton()
export class SignaturesPortalController {
  constructor(
    @inject(ListMySignaturesUseCase) private readonly listMySignatures: ListMySignaturesUseCase,
    @inject(GetMySignatureUseCase) private readonly getMySignature: GetMySignatureUseCase,
    @inject(OpenMySignatureUseCase) private readonly openMySignature: OpenMySignatureUseCase,
    @inject(DownloadMySignatureContentUseCase)
    private readonly downloadMySignatureContent: DownloadMySignatureContentUseCase,
    @inject(StartMySignatureStepUpUseCase)
    private readonly startMySignatureStepUp: StartMySignatureStepUpUseCase,
    @inject(ActOnMySignatureUseCase) private readonly actOnMySignature: ActOnMySignatureUseCase,
  ) {}

  async mySignatures(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = validateDto(MySignaturesQueryDto, request.query ?? {});
    const data = await this.listMySignatures.execute(contextOf(request), {
      scope: query.scope ?? "pending",
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
    return reply.status(200).send(ok(data, "Solicitudes de firma."));
  }

  async detail(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    const data = await this.getMySignature.execute(contextOf(request), signerId);
    return reply.status(200).send(ok(data, "Solicitud de firma."));
  }

  async open(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    rejectBody(request);
    const data = await this.openMySignature.execute(contextOf(request), signerId);
    return reply.status(200).send(ok(data, "Documento abierto para su revisión."));
  }

  async content(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    return this.download(request, reply, "original");
  }

  async finalContent(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    return this.download(request, reply, "final");
  }

  private async download(
    request: FastifyRequest,
    reply: FastifyReply,
    variant: SignatureContentVariant,
  ): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    const content = await this.downloadMySignatureContent.execute(
      contextOf(request),
      signerId,
      variant,
    );
    return sendDocumentContent(reply, content);
  }

  async stepUp(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    rejectBody(request);
    const data = await this.startMySignatureStepUp.execute(contextOf(request), signerId);
    return reply.status(201).send(created(data, "Código de verificación solicitado."));
  }

  async sign(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    const body = validateDto(SignMySignatureRequestDto, request.body);
    const data = await this.actOnMySignature.execute(contextOf(request), signerId, {
      kind: "sign",
      input: { challengeId: body.challenge_id, code: body.code, typedName: body.typed_name },
    });
    return reply.status(200).send(ok(data, "Documento firmado."));
  }

  async approve(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    const body = validateDto(ApproveMySignatureRequestDto, request.body);
    const data = await this.actOnMySignature.execute(contextOf(request), signerId, {
      kind: "approve",
      input: { challengeId: body.challenge_id, code: body.code },
    });
    return reply.status(200).send(ok(data, "Documento aprobado."));
  }

  async decline(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const signerId = signerIdOf(request);
    const body = validateDto(DeclineMySignatureRequestDto, request.body);
    const data = await this.actOnMySignature.execute(contextOf(request), signerId, {
      kind: "decline",
      input: { reasonCode: body.reason_code, comment: body.comment ?? null },
    });
    return reply.status(200).send(ok(data, "Firma rechazada."));
  }
}
