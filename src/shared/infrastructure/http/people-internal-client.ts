/**
 * Cliente saliente de LECTURA de confianza hacia `people` por el canal trusted-service. Implementa
 * `IPeopleInternalClient`.
 *
 * `GET {PEOPLE_INTERNAL_URL}/api/v1/people/internal/celebrations?windowDays=<n>`
 * `GET {PEOPLE_INTERNAL_URL}/api/v1/people/internal/team-status?managerEmployeeId=<id>&date=<AAAA-MM-DD>`
 * `GET {PEOPLE_INTERNAL_URL}/api/v1/people/internal/self-custom-fields?employeeId=<id>` (Lote 8.1)
 *   x-service-name: self-service
 *   x-internal-api-key: <clave per-caller de lectura de self-service>
 *   x-tenant-id: <tenantId del principal verificado>
 *
 * NO reenvía el token del usuario: es una llamada de confianza per-caller (distinta del `PeopleClient`
 * pass-through, que SÍ reenvía el Bearer a `/employees/me`). Desenvuelve el envelope `ResponseDto`
 * (`{ data }`). Cualquier fallo (contrato, 4xx, 5xx, red, timeout, cuerpo ilegible) se traduce a
 * `SELF_UPSTREAM_UNAVAILABLE`: no es culpa del usuario, y un 401/403 aquí sería un error de despliegue
 * (clave de lectura mal provista), no del colaborador. La clave NUNCA se escribe en logs ni errores.
 *
 * `self-custom-fields` se valida con esquema ESTRICTO (a diferencia de las celebraciones, que descartan
 * filas sueltas): una sola fila fuera de contrato invalida la respuesta entera (→ 503), porque son datos
 * de la propia ficha y mostrar una lista incompleta en silencio sería peor que el error. Los valores de
 * los campos NUNCA se escriben en logs ni en errores: solo el status de people.
 */
import {
  CUSTOM_FIELD_TYPES,
  type AbsentTeamMemberDto,
  type CelebrationDto,
  type CelebrationType,
  type CustomFieldType,
  type CustomFieldValue,
  type IPeopleInternalClient,
  type SelfCustomFieldDto,
  type TeamMemberDto,
  type TeamStatusDto,
} from "../../../modules/self-portal/application/ports/people-internal-client.port";
import { fail } from "../../errors/app-error";
import { childLogger } from "../../logger/logger";
import { rootLogger } from "../services/winston-logger";
import {
  asNonNegativeNumber,
  asString,
  fetchOnce,
  isRetryableStatus,
  safeJson,
  UpstreamError,
  withTransientRetry,
} from "./internal-http";

const log = childLogger("people-internal-client");
const SERVICE_SLUG = "self-service";
const CELEBRATIONS_PATH = "/api/v1/people/internal/celebrations";
const TEAM_STATUS_PATH = "/api/v1/people/internal/team-status";
const SELF_CUSTOM_FIELDS_PATH = "/api/v1/people/internal/self-custom-fields";

const CELEBRATION_TYPES: readonly CelebrationType[] = ["BIRTHDAY", "WORK_ANNIVERSARY"];

/** Cadena tal cual (admite `""`, p. ej. `departmentName` sin resolver); fallback si no es string. */
const asPlainString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asCelebrationType = (value: unknown): CelebrationType | null =>
  typeof value === "string" && (CELEBRATION_TYPES as readonly string[]).includes(value)
    ? (value as CelebrationType)
    : null;

/** Mapea una fila a `CelebrationDto`, o `null` si le falta un campo clave (se descarta la fila). */
const parseCelebration = (raw: unknown): CelebrationDto | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const employeeId = asString(r.employeeId);
  const type = asCelebrationType(r.type);
  const month = asNonNegativeNumber(r.month);
  const day = asNonNegativeNumber(r.day);
  const date = asString(r.date);
  if (employeeId === null || type === null || month === null || day === null || date === null) {
    return null;
  }
  const years = asNonNegativeNumber(r.years);
  return {
    employeeId,
    fullName: asPlainString(r.fullName),
    departmentName: asPlainString(r.departmentName),
    type,
    month,
    day,
    date,
    // `years` es `number | null` por contrato (null en cumpleaños): cualquier no-número → null.
    years,
  };
};

/** Mapea un miembro del equipo, o `null` si le falta el `employeeId`. */
const parseTeamMember = (raw: unknown): TeamMemberDto | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const employeeId = asString(r.employeeId);
  if (employeeId === null) {
    return null;
  }
  return { employeeId, fullName: asPlainString(r.fullName) };
};

/** Mapea un ausente, o `null` si le falta el `employeeId`. */
const parseAbsentTeamMember = (raw: unknown): AbsentTeamMemberDto | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const employeeId = asString(r.employeeId);
  if (employeeId === null) {
    return null;
  }
  return {
    employeeId,
    fullName: asPlainString(r.fullName),
    category: asPlainString(r.category),
    startDate: asPlainString(r.startDate),
    endDate: asPlainString(r.endDate),
    returnDate: asPlainString(r.returnDate),
  };
};

/** Mapea el envelope a `TeamStatusDto`, o `null` si el cuerpo no cumple el contrato. */
const parseTeamStatus = (
  data: unknown,
  managerEmployeeId: string,
  date: string,
): TeamStatusDto | null => {
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const d = data as Record<string, unknown>;
  const teamSize = asNonNegativeNumber(d.teamSize);
  if (teamSize === null || !Array.isArray(d.notCheckedIn) || !Array.isArray(d.absentToday)) {
    return null;
  }
  return {
    managerEmployeeId: asString(d.managerEmployeeId) ?? managerEmployeeId,
    date: asString(d.date) ?? date,
    teamSize,
    notCheckedIn: d.notCheckedIn
      .map(parseTeamMember)
      .filter((member): member is TeamMemberDto => member !== null),
    absentToday: d.absentToday
      .map(parseAbsentTeamMember)
      .filter((member): member is AbsentTeamMemberDto => member !== null),
  };
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const asCustomFieldType = (value: unknown): CustomFieldType | null =>
  typeof value === "string" && (CUSTOM_FIELD_TYPES as readonly string[]).includes(value)
    ? (value as CustomFieldType)
    : null;

/**
 * ¿`value` tiene la forma que exige su `type` (brief § 4.1)? `null` se admite (el tipo compartido
 * `CustomFieldValue` lo incluye), aunque people solo devuelve campos con valor.
 */
const isValueOfType = (type: CustomFieldType, value: unknown): value is CustomFieldValue => {
  if (value === null) {
    return true;
  }
  switch (type) {
    case "TEXT":
    case "LONG_TEXT":
    case "SELECT":
      return typeof value === "string";
    case "DATE":
      return typeof value === "string" && DATE_ONLY.test(value);
    case "NUMBER":
      return typeof value === "number" && Number.isFinite(value);
    case "BOOLEAN":
      return typeof value === "boolean";
    case "MULTI_SELECT":
      return Array.isArray(value) && value.every((option) => typeof option === "string");
  }
};

/**
 * Mapea una fila a `SelfCustomFieldDto` proyectando SOLO los cinco campos del contrato (cualquier otro
 * que traiga people no se reenvía), o `null` si la fila no cumple el contrato.
 */
const parseSelfCustomField = (raw: unknown): SelfCustomFieldDto | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const key = asString(r.key);
  const label = asString(r.label);
  const type = asCustomFieldType(r.type);
  if (key === null || label === null || type === null || typeof r.displayValue !== "string") {
    return null;
  }
  if (!("value" in r) || !isValueOfType(type, r.value)) {
    return null;
  }
  const value = Array.isArray(r.value) ? [...(r.value as string[])] : r.value;
  return { key, label, type, value, displayValue: r.displayValue };
};

/** Mapea el envelope `{ items }` entero, o `null` si CUALQUIER fila incumple el contrato. */
const parseSelfCustomFields = (data: unknown): readonly SelfCustomFieldDto[] | null => {
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const items = (data as Record<string, unknown>).items;
  if (!Array.isArray(items)) {
    return null;
  }
  const parsed = items.map(parseSelfCustomField);
  return parsed.every((item): item is SelfCustomFieldDto => item !== null) ? parsed : null;
};

export class PeopleInternalClient implements IPeopleInternalClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly internalApiKey: string,
    private readonly timeoutMs: number,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async getCelebrations(tenantId: string, windowDays?: number): Promise<readonly CelebrationDto[]> {
    const query =
      windowDays === undefined ? "" : `?windowDays=${encodeURIComponent(String(windowDays))}`;
    const url = `${this.baseUrl}${CELEBRATIONS_PATH}${query}`;
    try {
      return await withTransientRetry(rootLogger(), "people:getCelebrations", async () => {
        const response = await fetchOnce({
          url,
          method: "GET",
          headers: {
            "x-service-name": SERVICE_SLUG,
            "x-internal-api-key": this.internalApiKey,
            "x-tenant-id": tenantId,
          },
          timeoutMs: this.timeoutMs,
        });
        if (response.status === 200) {
          const body = (await safeJson(response)) as { data?: unknown } | null;
          if (!Array.isArray(body?.data)) {
            throw new UpstreamError("people devolvió un cuerpo ilegible.", false, 200);
          }
          return body.data
            .map(parseCelebration)
            .filter((item): item is CelebrationDto => item !== null);
        }
        throw new UpstreamError(
          `people respondió ${String(response.status)} en /internal/celebrations.`,
          isRetryableStatus(response.status),
          response.status,
        );
      });
    } catch (error) {
      log.error("people no pudo devolver las celebraciones del tenant.", {
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
  }

  async getTeamStatus(
    tenantId: string,
    managerEmployeeId: string,
    date: string,
  ): Promise<TeamStatusDto> {
    const url =
      `${this.baseUrl}${TEAM_STATUS_PATH}` +
      `?managerEmployeeId=${encodeURIComponent(managerEmployeeId)}&date=${encodeURIComponent(date)}`;
    try {
      return await withTransientRetry(rootLogger(), "people:getTeamStatus", async () => {
        const response = await fetchOnce({
          url,
          method: "GET",
          headers: {
            "x-service-name": SERVICE_SLUG,
            "x-internal-api-key": this.internalApiKey,
            "x-tenant-id": tenantId,
          },
          timeoutMs: this.timeoutMs,
        });
        if (response.status === 200) {
          const body = (await safeJson(response)) as { data?: unknown } | null;
          const teamStatus = parseTeamStatus(body?.data, managerEmployeeId, date);
          if (teamStatus === null) {
            throw new UpstreamError("people devolvió un estado de equipo ilegible.", false, 200);
          }
          return teamStatus;
        }
        throw new UpstreamError(
          `people respondió ${String(response.status)} en /internal/team-status.`,
          isRetryableStatus(response.status),
          response.status,
        );
      });
    } catch (error) {
      log.error("people no pudo devolver el estado del equipo.", {
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
  }

  async getSelfCustomFields(
    tenantId: string,
    employeeId: string,
  ): Promise<readonly SelfCustomFieldDto[]> {
    const url =
      `${this.baseUrl}${SELF_CUSTOM_FIELDS_PATH}` + `?employeeId=${encodeURIComponent(employeeId)}`;
    try {
      return await withTransientRetry(rootLogger(), "people:getSelfCustomFields", async () => {
        const response = await fetchOnce({
          url,
          method: "GET",
          headers: {
            "x-service-name": SERVICE_SLUG,
            "x-internal-api-key": this.internalApiKey,
            "x-tenant-id": tenantId,
          },
          timeoutMs: this.timeoutMs,
        });
        if (response.status === 200) {
          const body = (await safeJson(response)) as { data?: unknown } | null;
          const fields = parseSelfCustomFields(body?.data);
          if (fields === null) {
            // Sin el cuerpo ni la fila en el mensaje: llevaría valores de campos personalizados.
            throw new UpstreamError("people devolvió campos personalizados ilegibles.", false, 200);
          }
          return fields;
        }
        throw new UpstreamError(
          `people respondió ${String(response.status)} en /internal/self-custom-fields.`,
          isRetryableStatus(response.status),
          response.status,
        );
      });
    } catch (error) {
      log.error("people no pudo devolver los campos personalizados del empleado.", {
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
  }
}
