/**
 * Puerto saliente hacia las encuestas eNPS de `talent` (GAP-048, Lote 4.6B, contrato B5/B8 y
 * compartido 3). Canal interno de confianza `/api/v1/talent/internal/enps/*` (no expuesto por
 * Traefik): NO reenvía el token del usuario.
 *
 * Dos superficies con claves distintas: `listPending` (lectura, `TALENT_INTERNAL_READ_KEY_FILE`) y
 * `submitResponse` (escritura, `TALENT_INTERNAL_WRITE_KEY_FILE`). Toda llamada lleva `X-Tenant-Id` y
 * `X-Employee-Id` (C-69: el empleado viaja SIEMPRE en cabecera, nunca en la URL ni en la query).
 *
 * Anonimato (D-5, C-69): el adaptador no registra el empleado, la puntuación ni el comentario en
 * ningún log ni error. La respuesta se envía UNA sola vez (C-73): sin reintento ante fallo
 * transitorio; un timeout o un fallo de red es 503.
 */

/** Quién responde: tenant del principal verificado y empleado resuelto por people (nunca del cliente). */
export interface EnpsCaller {
  readonly tenantId: string;
  readonly employeeId: string;
}

/** Campaña `OPEN`, en ventana (hoy VET) y sin participación del empleado. */
export interface PendingEnpsCampaign {
  readonly id: string;
  readonly title: string;
  /** `AAAA-MM-DD` (VET). */
  readonly startsOn: string;
  readonly endsOn: string;
}

/**
 * Resultado de `pending`: `eligible: false` cuando talent no reconoce al empleado como `ACTIVE` en su
 * read-model (404 del canal); el caso de uso lo traduce a una lista vacía.
 */
export type PendingEnps =
  | { readonly eligible: true; readonly campaigns: readonly PendingEnpsCampaign[] }
  | { readonly eligible: false };

export interface EnpsResponseInput {
  /** Entero 0–10 (validado por el DTO). */
  readonly score: number;
  /** Ya recortado; `null` si no hay comentario (vacío = `null`). */
  readonly comment: string | null;
}

export interface IEnpsClient {
  /**
   * `GET /talent/internal/enps/pending` (lectura; reintenta ante fallo transitorio). 404 `TALENP0006` de talent →
   * `{ eligible: false }`; cualquier otra cosa no prevista → 503 `SSVSLF0002`.
   */
  listPending(caller: EnpsCaller): Promise<PendingEnps>;

  /**
   * `POST /talent/internal/enps/campaigns/:id/responses` (escritura, UN solo `fetch`, C-73). Errores:
   * 409 `SSVENP0001` (ya respondió), 404 `SSVENP0002`, 422 `SSVENP0003`; timeout, red o cualquier
   * otra respuesta → 503 `SSVSLF0002` sin reintento.
   */
  submitResponse(
    caller: EnpsCaller,
    campaignId: string,
    response: EnpsResponseInput,
  ): Promise<void>;
}
