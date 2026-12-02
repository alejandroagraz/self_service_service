import { inject, injectable } from "tsyringe";

import { AGGREGATE_TYPES, PUBLISHED_EVENTS } from "../../../../shared/application/event-types";
import { TOKENS } from "../../../../shared/container/tokens";
import type { IUnitOfWork } from "../../../../shared/domain/repositories/unit-of-work.interface";
import type { IClock } from "../../../../shared/domain/services/clock.interface";
import type { ILogger } from "../../../../shared/domain/services/logger.interface";
import { fail } from "../../../../shared/errors/app-error";
import type { DocumentContentStream, IDocumentsClient } from "../ports/documents-client.port";
import type { EvidenceAccessScope, IOvertimeClient } from "../ports/overtime-client.port";
import type { IPeopleClient } from "../ports/people-client.port";

export interface DownloadOvertimeEvidenceCommand {
  readonly tenantId: string;
  readonly userId: string;
  readonly userBearerToken: string;
  readonly requestId: string;
  readonly documentId: string;
  /** `SELF`: `/me/overtime-requests/:id/evidence/:documentId`; `TEAM`: `/team/overtime-exceptions/…`. */
  readonly scope: EvidenceAccessScope;
}

/**
 * Descarga de una evidencia de una solicitud de horas extra (Lote 4.5A §6/§7):
 *   1. el empleado del principal se resuelve vía people (`/employees/me`, pass-through; nunca del
 *      cliente);
 *   2. people (`evidence-access`, clave de lectura, `X-Acting-User-Id`) confirma que el `documentId`
 *      está en la solicitud y que el actor es su empleado (`SELF`) o su supervisor directo según la
 *      foto `supervisor_employee_id` (`TEAM`), y devuelve el empleado DUEÑO; si no, sin distinguir
 *      ajena de inexistente: `SELF` → 404 `SSVDOC0001` (403 `SSVCOM0003` si el actor no es el
 *      usuario), `TEAM` → 403 `SSVOVT0010`; documents no se llama;
 *   3. el contenido se reenvía en stream desde documents con `x-employee-id` = ese dueño y
 *      `?kind=OVERTIME_EVIDENCE` (C7 y M-3: documents vuelve a comprobar la pertenencia y el kind);
 *   4. SOLO en `TEAM` (M16, MD-5 § 9.2 y C-8): con las cabeceras 200 de documents ya recibidas y ANTES de
 *      devolver el stream (antes del primer byte al navegador), una transacción corta (`withTenant`)
 *      encola `overtime_request.evidence_accessed` en el Outbox (rastro WORM de la lectura de un
 *      tercero). `SELF` no emite: el empleado lee lo suyo. Fail-closed: si el enqueue o el COMMIT
 *      fallan, la descarga se DESCARTA aguas arriba (`discard`: socket hacia documents cerrado, sin
 *      contar como `client_closed` en `self_service_document_stream_aborts_total`) y se responde 503
 *      `SSVCOM0014` (persistencia propia del BFF; no `SSVSLF0002`, que es un hermano caído). Nunca se
 *      sirve un byte sin rastro.
 *
 * Temporizador de inactividad (A7): la vigilancia del cuerpo arranca con `openContent`, así que corre
 * DURANTE esa transacción corta. Mientras documents siga enviando, o la etapa retenga bytes que nadie
 * ha recogido aún (contrapresión), no dispara; solo una transacción más larga que `idleMs` con los
 * búferes vacíos cortaría el stream (y entonces documents ya estaría en silencio de verdad). El techo
 * total (`maxDurationMs`) también cuenta ese tiempo.
 *
 * No se llama a documents ni se escribe nada si people deniega (paso 2).
 */
@injectable()
export class DownloadOvertimeEvidenceUseCase {
  constructor(
    @inject(TOKENS.PeopleClient) private readonly people: IPeopleClient,
    @inject(TOKENS.OvertimeClient) private readonly overtime: IOvertimeClient,
    @inject(TOKENS.DocumentsClient) private readonly documents: IDocumentsClient,
    @inject(TOKENS.UnitOfWork) private readonly uow: IUnitOfWork,
    @inject(TOKENS.Clock) private readonly clock: IClock,
    @inject(TOKENS.Logger) private readonly log: ILogger,
  ) {}

  async execute(command: DownloadOvertimeEvidenceCommand): Promise<DocumentContentStream> {
    const profile = await this.people.getMyProfile(command.userBearerToken);
    const access = await this.overtime.getEvidenceAccess(
      { tenantId: command.tenantId, actingUserId: command.userId },
      command.requestId,
      {
        documentId: command.documentId,
        actorEmployeeId: profile.employeeId,
        scope: command.scope,
      },
    );
    const content = await this.documents.openContent(
      { tenantId: command.tenantId, employeeId: access.employeeId },
      command.documentId,
      { notFound: "SELF_DOCUMENT_NOT_FOUND", pending: "SELF_DOCUMENT_NOT_FOUND" },
      // M-3: solo una evidencia; un id de otro kind (p. ej. un recibo) → 404 de documents.
      { kind: "OVERTIME_EVIDENCE" },
    );
    if (command.scope === "TEAM") {
      await this.recordTeamAccess(command, profile.employeeId, access.employeeId, content);
    }
    return content;
  }

  /**
   * Encola `overtime_request.evidence_accessed` (paso 4 de la cabecera). Payload en snake_case, sin
   * PII: solo identificadores y el instante. Si falla, descarta el stream y lanza `SSVCOM0014`.
   */
  private async recordTeamAccess(
    command: DownloadOvertimeEvidenceCommand,
    actorEmployeeId: string,
    ownerEmployeeId: string,
    content: DocumentContentStream,
  ): Promise<void> {
    try {
      await this.uow.withTenant(command.tenantId, async (repos) => {
        await repos.outbox.enqueue({
          aggregateType: AGGREGATE_TYPES.OVERTIME_REQUEST,
          aggregateId: command.requestId,
          eventType: PUBLISHED_EVENTS.OVERTIME_REQUEST_EVIDENCE_ACCESSED,
          tenantId: command.tenantId,
          payload: {
            overtime_request_id: command.requestId,
            document_id: command.documentId,
            employee_id: ownerEmployeeId,
            actor_user_id: command.userId,
            actor_employee_id: actorEmployeeId,
            accessed_at: this.clock.now().toISOString(),
          },
        });
      });
    } catch (error) {
      content.discard();
      this.log.error(
        "No se pudo registrar el acceso a la evidencia del equipo; la descarga se aborta sin servirla.",
        {
          code: "SELF_EVIDENCE_ACCESS_AUDIT_FAILED",
          requestId: command.requestId,
          documentId: command.documentId,
          // Solo la clase y el código (AppError o SQLSTATE de pg), NUNCA el mensaje: el del driver puede
          // arrastrar valores de la sentencia o de la conexión.
          ...errorIdentity(error),
        },
      );
      throw fail("INTERNAL_PERSISTENCE_UNAVAILABLE");
    }
  }
}

/** Clase y código de un error para el log, sin su mensaje (C-5 de la revisión de guardian). */
const errorIdentity = (error: unknown): { errorName: string; errorCode?: string } => {
  const errorName =
    error instanceof Error ? error.constructor.name : error === null ? "null" : typeof error;
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" || typeof code === "number"
    ? { errorName, errorCode: String(code) }
    : { errorName };
};
