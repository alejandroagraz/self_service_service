/**
 * Controller HTTP de los documentos recibidos por distribución en el portal (Lote 8.3B, brief común
 * § 7). Delgado (rulebook §7.1): valida query/params, invoca el caso de uso y arma la respuesta.
 *
 * El `tenantId` sale SIEMPRE del principal verificado y el `employeeId` del perfil de people (C10):
 * ningún parámetro, cabecera ni campo del cliente lo fija. `open` y `acknowledge` no llevan cuerpo:
 * cualquier campo (p. ej. `employeeId`) → 422 `SSVCOM0001` sin llamar a ningún hermano.
 *
 * Nunca se registran título, mensaje ni nombre de fichero de una entrega.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { inject, singleton } from "tsyringe";

import { ok } from "../../../../../shared/application/response.dto";
import { fail } from "../../../../../shared/errors/app-error";
import {
  bearerOf,
  principalOf,
} from "../../../../../shared/infrastructure/http/middlewares/authentication.middleware";
import { validateDto } from "../../../../../shared/infrastructure/http/validate-dto";
import {
  MyDeliveriesQueryDto,
  MyDeliveryParamsDto,
} from "../../../application/dtos/self-portal-deliveries.dto";
import { AcknowledgeMyDeliveryUseCase } from "../../../application/use-cases/acknowledge-my-delivery.use-case";
import { DownloadMyDeliveryContentUseCase } from "../../../application/use-cases/download-my-delivery-content.use-case";
import { ListMyDeliveriesUseCase } from "../../../application/use-cases/list-my-deliveries.use-case";
import { OpenMyDeliveryUseCase } from "../../../application/use-cases/open-my-delivery.use-case";
import { rejectQueryParams, sendDocumentContent } from "./document-content-reply";

/** Acciones sin cuerpo: se admite ausente, `null` o `{}`; cualquier otra cosa → 422. */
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
        issue: "Campo no admitido: la entrega y el empleado los determina el servidor.",
      })),
    );
  }
  throw fail("VALIDATION_FAILED", [{ field: "body", issue: "Esta acción no lleva cuerpo." }]);
};

/** Parámetros de la entrega (uuid en minúsculas) sin query ni cuerpo. */
const deliveryIdOf = (request: FastifyRequest, withBody: boolean): string => {
  const { deliveryId } = validateDto(MyDeliveryParamsDto, request.params ?? {});
  rejectQueryParams(request);
  if (withBody) {
    rejectBody(request);
  }
  return deliveryId.toLowerCase();
};

@singleton()
export class DeliveriesPortalController {
  constructor(
    @inject(ListMyDeliveriesUseCase) private readonly listMyDeliveries: ListMyDeliveriesUseCase,
    @inject(OpenMyDeliveryUseCase) private readonly openMyDelivery: OpenMyDeliveryUseCase,
    @inject(DownloadMyDeliveryContentUseCase)
    private readonly downloadMyDeliveryContent: DownloadMyDeliveryContentUseCase,
    @inject(AcknowledgeMyDeliveryUseCase)
    private readonly acknowledgeMyDelivery: AcknowledgeMyDeliveryUseCase,
  ) {}

  async myDeliveries(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const query = validateDto(MyDeliveriesQueryDto, request.query ?? {});
    const result = await this.listMyDeliveries.execute(principal.tenantId, bearerOf(request), {
      page: query.page === undefined ? undefined : Number(query.page),
    });
    return reply.status(200).send(ok(result.items, "Documentos recibidos.", result.meta));
  }

  async open(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const deliveryId = deliveryIdOf(request, true);
    const data = await this.openMyDelivery.execute(
      principal.tenantId,
      bearerOf(request),
      deliveryId,
    );
    return reply.status(200).send(ok(data, "Documento recibido abierto."));
  }

  async content(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const deliveryId = deliveryIdOf(request, false);
    const content = await this.downloadMyDeliveryContent.execute(
      principal.tenantId,
      bearerOf(request),
      deliveryId,
    );
    return sendDocumentContent(reply, content);
  }

  async acknowledge(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const principal = principalOf(request);
    const deliveryId = deliveryIdOf(request, true);
    const data = await this.acknowledgeMyDelivery.execute(
      principal.tenantId,
      bearerOf(request),
      deliveryId,
    );
    return reply.status(200).send(ok(data, "Acuse registrado."));
  }
}
