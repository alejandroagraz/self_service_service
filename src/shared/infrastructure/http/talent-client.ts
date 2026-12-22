/**
 * Cliente saliente de confianza hacia las encuestas eNPS de `talent` (GAP-048, Lote 4.6B; contrato
 * `lote-4.6-paso0-contratos.md` B5/B8 y compartido 3). Implementa `IEnpsClient`.
 *
 *   GET  {TALENT_INTERNAL_URL}/api/v1/talent/internal/enps/pending                       (lectura)
 *   POST {TALENT_INTERNAL_URL}/api/v1/talent/internal/enps/campaigns/:id/responses        (ESCRITURA)
 *
 * Cabeceras: `x-service-name: self-service`, `x-internal-api-key` (clave de lectura en `pending`, de
 * escritura en `responses`), `x-tenant-id` (tenant del principal) y `x-employee-id` (empleado resuelto
 * por people). El empleado viaja SOLO en cabecera (C-69): nunca en la URL ni en la query, de modo que
 * ni el log `request` de talent ni los mensajes de `UpstreamError` (que citan la URL) lo contienen. NO
 * reenvía el token del usuario.
 *
 * - `pending` reintenta ante fallo transitorio (502/503/504/red; MD-11) con `withTransientRetry`.
 * - `responses` hace UN SOLO `fetch`, sin `withTransientRetry` (C-73): la escritura no es idempotente
 *   para el usuario (un reintento tras un fallo ambiguo devolvería un 409 por su propia primera
 *   respuesta). Timeout o red → 503 sin reintento.
 *
 * Mapeo de errores: solo el par EXACTO (status, código de talent) previsto se traduce (`TALENP0001`
 * 404 campaña, `TALENP0006` 404 empleado no ACTIVE, `TALENP0005` 409 doble respuesta, `TALENP0004` 422
 * fuera de ventana o no OPEN); todo lo demás (401 `TALSVC0001` del canal, 422 `TALCOM0001` de
 * cabeceras/cuerpo, 400 `TALCOM0008`, otro código, 5xx, red, timeout, contrato de respuesta roto) es
 * `SELF_UPSTREAM_UNAVAILABLE` (503): el usuario no hizo nada mal.
 *
 * Anonimato (D-5, C-69): los logs de este módulo llevan solo el paso, el status y el código de talent;
 * nunca el empleado, la puntuación ni el comentario. Las claves NUNCA se escriben en logs ni errores.
 */
import type {
  EnpsCaller,
  EnpsResponseInput,
  IEnpsClient,
  PendingEnps,
  PendingEnpsCampaign,
} from "../../../modules/self-portal/application/ports/enps-client.port";
import { fail } from "../../errors/app-error";
import type { ErrorKey } from "../../errors/error-catalog";
import { childLogger } from "../../logger/logger";
import { rootLogger } from "../services/winston-logger";
import {
  fetchOnce,
  isRetryableStatus,
  safeJson,
  UpstreamError,
  withTransientRetry,
} from "./internal-http";
import {
  arrayOf,
  broken,
  ContractViolation,
  dateOf,
  objectOf,
  stringOf,
  uuidOf,
  type Json,
} from "./time-internal-http";

const log = childLogger("talent-client");
/** Slug con que talent identifica a este llamador en su mapa per-caller de claves. */
const SERVICE_SLUG = "self-service";
const INTERNAL_PREFIX = "/api/v1/talent/internal/enps";
const PENDING_STEP = "talent:listPendingEnps";
const SUBMIT_STEP = "talent:submitEnpsResponse";

/** Códigos del catálogo de talent del canal eNPS (`talent_service/src/shared/errors/error-catalog.ts`). */
const TALENT_CAMPAIGN_NOT_FOUND = "TALENP0001";
const TALENT_OUTSIDE_WINDOW = "TALENP0004";
const TALENT_ALREADY_RESPONDED = "TALENP0005";
const TALENT_EMPLOYEE_NOT_ACTIVE = "TALENP0006";

interface MappedError {
  readonly status: number;
  readonly key: ErrorKey;
}

/** Código de talent en `responses` → status con que debe llegar y clave del BFF (contrato 3/4). */
const SUBMIT_ERRORS: Readonly<Record<string, MappedError>> = {
  [TALENT_ALREADY_RESPONDED]: { status: 409, key: "ENPS_ALREADY_RESPONDED" },
  [TALENT_CAMPAIGN_NOT_FOUND]: { status: 404, key: "ENPS_CAMPAIGN_NOT_FOUND" },
  // Sin oráculo: campaña inexistente y empleado no ACTIVE dan la misma respuesta al usuario.
  [TALENT_EMPLOYEE_NOT_ACTIVE]: { status: 404, key: "ENPS_CAMPAIGN_NOT_FOUND" },
  [TALENT_OUTSIDE_WINDOW]: { status: 422, key: "ENPS_CAMPAIGN_NOT_OPEN" },
};

const codeOf = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const { code } = body as Json;
  return typeof code === "string" ? code : undefined;
};

const mappedSubmitError = (status: number, code: string | undefined): ErrorKey | undefined => {
  if (code === undefined || !Object.hasOwn(SUBMIT_ERRORS, code)) {
    return undefined;
  }
  const mapped = SUBMIT_ERRORS[code];
  return mapped.status === status ? mapped.key : undefined;
};

/** Ítem de `pending`: SOLO los campos del contrato; cualquier extra se descarta. */
const parseCampaign = (raw: unknown, field: string): PendingEnpsCampaign => {
  const c = objectOf(raw, field);
  const title = stringOf(c.title, `${field}.title`);
  return {
    id: uuidOf(c.id, `${field}.id`),
    title: title.length > 0 ? title : broken(`${field}.title`),
    startsOn: dateOf(c.startsOn, `${field}.startsOn`),
    endsOn: dateOf(c.endsOn, `${field}.endsOn`),
  };
};

export const parsePending = (data: unknown): PendingEnpsCampaign[] => {
  const d = objectOf(data, "data");
  return arrayOf(d.campaigns, "data.campaigns").map((item, index) =>
    parseCampaign(item, `data.campaigns[${String(index)}]`),
  );
};

export class TalentClient implements IEnpsClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly readKey: string,
    private readonly writeKey: string,
    private readonly timeoutMs: number,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async listPending(caller: EnpsCaller): Promise<PendingEnps> {
    try {
      return await withTransientRetry(rootLogger(), PENDING_STEP, () =>
        this.pendingAttempt(caller),
      );
    } catch (error) {
      log.error("talent no pudo atender la llamada interna.", {
        step: PENDING_STEP,
        status: error instanceof UpstreamError ? error.status : undefined,
        reason: error instanceof UpstreamError ? error.message : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
  }

  async submitResponse(
    caller: EnpsCaller,
    campaignId: string,
    response: EnpsResponseInput,
  ): Promise<void> {
    const body = {
      score: response.score,
      ...(response.comment === null ? {} : { comment: response.comment }),
    };
    let upstream: Response;
    try {
      // UN solo intento (C-73): nada de `withTransientRetry`.
      upstream = await fetchOnce({
        url: `${this.baseUrl}${INTERNAL_PREFIX}/campaigns/${encodeURIComponent(campaignId)}/responses`,
        method: "POST",
        headers: { ...this.headersOf(this.writeKey, caller), "content-type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      // BJ-162 (F-1): sin `reason`. El mensaje de `fetchOnce` cita la URL, que lleva el id de la
      // campaña; basta el paso, si es transitorio y el tipo de error.
      log.error("talent no pudo atender la llamada interna.", {
        step: SUBMIT_STEP,
        retryable: error instanceof UpstreamError ? error.retryable : undefined,
        errorName: error instanceof Error ? error.name : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    if (upstream.status === 201) {
      await safeJson(upstream);
      return;
    }
    const code = codeOf(await safeJson(upstream));
    const mapped = mappedSubmitError(upstream.status, code);
    if (mapped !== undefined) {
      throw fail(mapped);
    }
    log.error("talent no pudo atender la llamada interna.", {
      step: SUBMIT_STEP,
      status: upstream.status,
      code,
    });
    throw fail("SELF_UPSTREAM_UNAVAILABLE");
  }

  private headersOf(apiKey: string, caller: EnpsCaller): Record<string, string> {
    return {
      "x-service-name": SERVICE_SLUG,
      "x-internal-api-key": apiKey,
      "x-tenant-id": caller.tenantId,
      "x-employee-id": caller.employeeId,
    };
  }

  private async pendingAttempt(caller: EnpsCaller): Promise<PendingEnps> {
    const response = await fetchOnce({
      url: `${this.baseUrl}${INTERNAL_PREFIX}/pending`,
      method: "GET",
      headers: this.headersOf(this.readKey, caller),
      timeoutMs: this.timeoutMs,
    });
    const body = await safeJson(response);
    if (response.status === 200) {
      if (typeof body !== "object" || body === null || !("data" in body)) {
        throw new UpstreamError(`${PENDING_STEP}: 200 sin data.`, false, 200);
      }
      try {
        return { eligible: true, campaigns: parsePending((body as Json).data) };
      } catch (error) {
        if (error instanceof ContractViolation) {
          // No es transitorio y no se inventan datos: el campo, nunca el valor.
          throw new UpstreamError(
            `${PENDING_STEP}: contrato roto en ${error.message}.`,
            false,
            200,
          );
        }
        throw error;
      }
    }
    const code = codeOf(body);
    // Empleado inexistente o no ACTIVE en el read-model de talent: sin encuestas para él.
    if (response.status === 404 && code === TALENT_EMPLOYEE_NOT_ACTIVE) {
      return { eligible: false };
    }
    throw new UpstreamError(
      `${PENDING_STEP}: talent respondió ${String(response.status)}${code === undefined ? "" : ` (${code})`}.`,
      isRetryableStatus(response.status),
      response.status,
    );
  }
}
