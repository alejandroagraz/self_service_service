/**
 * Controller HTTP de las encuestas eNPS del portal (GAP-048, Lote 4.6B). Delgado (rulebook §7.1):
 * valida params/cuerpo con su DTO, invoca el caso de uso y arma el `ResponseDto`.
 *
 * El `tenantId` sale SIEMPRE del principal verificado y el empleado lo resuelve people: ningún
 * `employeeId` se acepta del cliente (campo o parámetro no declarado → 422 `SSVCOM0001`). El Bearer solo
 * se reenvía a people (`/employees/me`).
 *
 * Anonimato (D-5, C-69): nada de este controller registra la puntuación ni el comentario; los errores de
 * validación usan mensajes fijos sin el valor recibido.
 */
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
  EnpsCampaignParamsDto,
  SubmitEnpsResponseRequestDto,
} from "../../../application/dtos/self-portal-enps.dto";
import { ListMyPendingEnpsUseCase } from "../../../application/use-cases/list-my-pending-enps.use-case";
import { SubmitMyEnpsResponseUseCase } from "../../../application/use-cases/submit-my-enps-response.use-case";

/** Ninguna de las dos rutas admite query: el empleado y la fecha los decide el servidor. */
const rejectQuery = (request: FastifyRequest): void => {
  const extraneous = Object.keys((request.query ?? {}) as object);
  if (extraneous.length > 0) {
    throw fail(
      "VALIDATION_FAILED",
      extraneous.map((field) => ({
        field,
        issue: "Parámetro no admitido: el empleado lo determina el servidor.",
      })),
    );
  }
};

@singleton()
export class EnpsPortalController {
  constructor(
    @inject(ListMyPendingEnpsUseCase)
    private readonly listMyPendingEnps: ListMyPendingEnpsUseCase,
    @inject(SubmitMyEnpsResponseUseCase)
    private readonly submitMyEnpsResponse: SubmitMyEnpsResponseUseCase,
  ) {}

  async pending(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    rejectQuery(request);
    const data = await this.listMyPendingEnps.execute(principal.tenantId, bearerOf(request));
    return reply.status(200).send(ok(data, "Encuestas pendientes."));
  }

  async submit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const { campaignId } = validateDto(EnpsCampaignParamsDto, request.params ?? {});
    rejectQuery(request);
    const dto = validateDto(SubmitEnpsResponseRequestDto, request.body ?? {});
    const comment = typeof dto.comment === "string" && dto.comment.length > 0 ? dto.comment : null;
    const data = await this.submitMyEnpsResponse.execute({
      tenantId: principal.tenantId,
      userBearerToken: bearerOf(request),
      campaignId: campaignId.toLowerCase(),
      score: dto.score,
      comment,
    });
    return reply.status(201).send(created(data, "Respuesta registrada."));
  }
}
