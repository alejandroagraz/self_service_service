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
 *
 * Procesos (Lote 8.5A, brief común § 4.2 y § 4.3):
 * `GET  {PEOPLE_INTERNAL_URL}/api/v1/people/internal/self-tasks?employeeId=<id>` (clave de LECTURA)
 * `POST {PEOPLE_INTERNAL_URL}/api/v1/people/internal/self-tasks/:taskId/complete` (clave de ESCRITURA,
 *   cuerpo `{ employeeId, note? }`, UN solo intento: completar no es idempotente y reintentar tras un
 *   fallo ambiguo devolvería un 409 por la propia primera llamada)
 * `PUT  {PEOPLE_INTERNAL_URL}/api/v1/people/internal/self-tasks/:taskId/custom-field` (Lote 8.5B,
 *   clave de ESCRITURA, cuerpo `{ employeeId, value }`, UN solo intento; el valor nunca se registra)
 * `GET  {PEOPLE_INTERNAL_URL}/api/v1/people/internal/team-tasks?managerEmployeeId=<id>` (LECTURA)
 *   Esquema ESTRICTO (una fila fuera de contrato → 503). Un rechazo 404/409/422 de people con código de
 *   dominio `PPL…` se propaga con su MISMO código y status (mensaje del BFF, nunca el de people); el 422
 *   de validación transversal (`PPLCOM0001`) se traduce a `SSVCOM0001`. 401/403 (clave rechazada), 404
 *   de ruta inexistente (`PPLCOM0006`, despliegue desalineado), 5xx, red, timeout o contrato roto → 503
 *   `SSVSLF0002`. Título, descripción y nota NUNCA se escriben en logs ni errores.
 */
import {
  CUSTOM_FIELD_TYPES,
  PROCESS_COMPLETION_RULES,
  PROCESS_INSTANCE_STATUSES,
  PROCESS_KINDS,
  PROCESS_SLOT_TYPES,
  PROCESS_TASK_KINDS,
  PROCESS_TASK_STATUSES,
  type AbsentTeamMemberDto,
  type CelebrationDto,
  type CelebrationType,
  type CompletedSelfTaskDto,
  type CustomFieldType,
  type CustomFieldValue,
  type IPeopleInternalClient,
  type ProcessCompletionRule,
  type ProcessInstanceStatus,
  type ProcessKind,
  type ProcessSlotType,
  type ProcessTaskKind,
  type ProcessTaskStatus,
  type SelfCustomFieldDto,
  type SelfTaskCustomFieldDto,
  type SelfTaskCustomFieldOptionDto,
  type SelfTaskCustomFieldValue,
  type SelfTaskDto,
  type SelfTaskInstanceDto,
  type TeamMemberDto,
  type TeamStatusDto,
  type TeamTaskMemberDto,
  type TeamTaskProcessDto,
} from "../../../modules/self-portal/application/ports/people-internal-client.port";
import { fail, failWith, type AppError } from "../../errors/app-error";
import { ERRORS } from "../../errors/error-catalog";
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
import {
  arrayOf,
  booleanOf,
  broken,
  ContractViolation,
  dateOf,
  nonNegativeIntegerOf,
  objectOf,
  oneOf,
  stringOf,
  uuidOf,
  type Json,
} from "./time-internal-http";

const log = childLogger("people-internal-client");
const SERVICE_SLUG = "self-service";
const CELEBRATIONS_PATH = "/api/v1/people/internal/celebrations";
const TEAM_STATUS_PATH = "/api/v1/people/internal/team-status";
const SELF_CUSTOM_FIELDS_PATH = "/api/v1/people/internal/self-custom-fields";
const SELF_TASKS_PATH = "/api/v1/people/internal/self-tasks";
const TEAM_TASKS_PATH = "/api/v1/people/internal/team-tasks";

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

// ───────────────────────────── Procesos (Lote 8.5A) ─────────────────────────────

const KIND_VALUES: ReadonlySet<string> = new Set(PROCESS_KINDS);
const TASK_STATUS_VALUES: ReadonlySet<string> = new Set(PROCESS_TASK_STATUSES);
const INSTANCE_STATUS_VALUES: ReadonlySet<string> = new Set(PROCESS_INSTANCE_STATUSES);
const SLOT_TYPE_VALUES: ReadonlySet<string> = new Set(PROCESS_SLOT_TYPES);
const COMPLETION_RULE_VALUES: ReadonlySet<string> = new Set(PROCESS_COMPLETION_RULES);
const TASK_KIND_VALUES: ReadonlySet<string> = new Set(PROCESS_TASK_KINDS);
const CUSTOM_FIELD_TYPE_VALUES: ReadonlySet<string> = new Set(CUSTOM_FIELD_TYPES);
const OPTION_TYPES: ReadonlySet<CustomFieldType> = new Set<CustomFieldType>([
  "SELECT",
  "MULTI_SELECT",
]);
/** Tope de opciones de una definición en people (`MAX_OPTIONS`, `custom-field.ts`). */
const MAX_CUSTOM_FIELD_OPTIONS = 100;

/** Ausente o `null` → `null`; si no, texto (campos opcionales que people puede omitir). */
const optionalStringOf = (value: unknown, field: string): string | null =>
  value === undefined || value === null ? null : stringOf(value, field);

const optionalDateOf = (value: unknown, field: string): string | null =>
  value === undefined || value === null ? null : dateOf(value, field);

const percentOf = (value: unknown, field: string): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : broken(field);

/** Ausente o `null` (campo que solo existe en otro tipo de tarea). */
const isAbsent = (value: unknown): boolean => value === undefined || value === null;

const parseCustomFieldOption = (raw: unknown): SelfTaskCustomFieldOptionDto => {
  const o = objectOf(raw, "customField.options[]");
  const value = stringOf(o.value, "customField.options[].value");
  if (value.length === 0) {
    broken("customField.options[].value");
  }
  return { value, label: stringOf(o.label, "customField.options[].label") };
};

/**
 * Campo de una tarea `FILL_FIELD` (Lote 8.5B, § 4.2). ESTRICTO: proyecta solo los seis campos del
 * contrato; `SELECT`/`MULTI_SELECT` exigen al menos una opción y el resto de tipos ninguna (people
 * guarda `options = NULL` en esos tipos: `null` se normaliza a `[]`). La clave y la etiqueta NUNCA
 * salen en el mensaje del contrato roto: solo el nombre del campo.
 */
const parseSelfTaskCustomField = (raw: unknown): SelfTaskCustomFieldDto => {
  const c = objectOf(raw, "customField");
  const type = oneOf(c.type, CUSTOM_FIELD_TYPE_VALUES, "customField.type") as CustomFieldType;
  const options = c.options === null ? [] : arrayOf(c.options, "customField.options");
  if (options.length > MAX_CUSTOM_FIELD_OPTIONS) {
    broken("customField.options");
  }
  if (OPTION_TYPES.has(type) !== options.length > 0) {
    broken("customField.options");
  }
  const key = stringOf(c.key, "customField.key");
  if (key.length === 0) {
    broken("customField.key");
  }
  return {
    definitionId: uuidOf(c.definitionId, "customField.definitionId"),
    key,
    label: stringOf(c.label, "customField.label"),
    type,
    required: booleanOf(c.required, "customField.required"),
    options: options.map(parseCustomFieldOption),
  };
};

const parseSelfTask = (raw: unknown): SelfTaskDto => {
  const t = objectOf(raw, "tasks[]");
  // Compatibilidad de despliegue (guardian B-5): un people anterior a 8.5B no envía `taskKind` y todas
  // sus tareas son manuales. AUSENTE (`undefined`) → `MANUAL`; presente fuera del enum (incluido
  // `null`) → contrato roto.
  const taskKind =
    t.taskKind === undefined
      ? "MANUAL"
      : (oneOf(t.taskKind, TASK_KIND_VALUES, "taskKind") as ProcessTaskKind);
  // Lote 8.5B: `customField` solo en `FILL_FIELD` y `linked` solo en `SIGNATURE`/`DELIVERY`, ambos
  // obligatorios en su tipo; en cualquier otro deben faltar (o ser `null`): si no → contrato roto.
  const customField =
    taskKind === "FILL_FIELD"
      ? parseSelfTaskCustomField(t.customField)
      : isAbsent(t.customField)
        ? null
        : broken("customField");
  const linked =
    taskKind === "SIGNATURE" || taskKind === "DELIVERY"
      ? booleanOf(t.linked, "linked")
      : isAbsent(t.linked)
        ? null
        : broken("linked");
  const slotTypes = arrayOf(t.slotTypes, "slotTypes").map(
    (slot) => oneOf(slot, SLOT_TYPE_VALUES, "slotTypes[]") as ProcessSlotType,
  );
  if (slotTypes.length === 0) {
    broken("slotTypes");
  }
  return {
    taskId: uuidOf(t.taskId, "taskId"),
    title: stringOf(t.title, "title"),
    description: optionalStringOf(t.description, "description"),
    dueOn: dateOf(t.dueOn, "dueOn"),
    status: oneOf(t.status, TASK_STATUS_VALUES, "status") as ProcessTaskStatus,
    slotTypes,
    completionRule: oneOf(
      t.completionRule,
      COMPLETION_RULE_VALUES,
      "completionRule",
    ) as ProcessCompletionRule,
    overdue: booleanOf(t.overdue, "overdue"),
    taskKind,
    customField,
    linked,
  };
};

const parseSelfTaskInstance = (raw: unknown): SelfTaskInstanceDto => {
  const i = objectOf(raw, "instances[]");
  const subject = objectOf(i.subject, "subject");
  return {
    instanceId: uuidOf(i.instanceId, "instanceId"),
    kind: oneOf(i.kind, KIND_VALUES, "kind") as ProcessKind,
    subject: {
      employeeId: uuidOf(subject.employeeId, "subject.employeeId"),
      firstName: stringOf(subject.firstName, "subject.firstName"),
      lastName: stringOf(subject.lastName, "subject.lastName"),
      departmentName: optionalStringOf(subject.departmentName, "subject.departmentName"),
    },
    tasks: arrayOf(i.tasks, "tasks").map(parseSelfTask),
  };
};

const parseSelfTasks = (data: unknown): readonly SelfTaskInstanceDto[] =>
  arrayOf(objectOf(data, "data").instances, "instances").map(parseSelfTaskInstance);

const parseCompletedSelfTask = (data: unknown, taskId: string): CompletedSelfTaskDto => {
  const d = objectOf(data, "data");
  const returnedTaskId = uuidOf(d.taskId, "taskId");
  if (returnedTaskId !== taskId.toLowerCase()) {
    // people confirmó OTRA tarea: no se da por buena.
    broken("taskId");
  }
  return {
    taskId: returnedTaskId,
    status: oneOf(d.status, TASK_STATUS_VALUES, "status") as ProcessTaskStatus,
    instanceStatus: oneOf(
      d.instanceStatus,
      INSTANCE_STATUS_VALUES,
      "instanceStatus",
    ) as ProcessInstanceStatus,
  };
};

const parseTeamTaskProcess = (raw: unknown): TeamTaskProcessDto => {
  const p = objectOf(raw, "processes[]");
  return {
    instanceId: uuidOf(p.instanceId, "instanceId"),
    kind: oneOf(p.kind, KIND_VALUES, "kind") as ProcessKind,
    progressPercent: percentOf(p.progressPercent, "progressPercent"),
    overdueTasks: nonNegativeIntegerOf(p.overdueTasks, "overdueTasks"),
    nextDueOn: optionalDateOf(p.nextDueOn, "nextDueOn"),
  };
};

const parseTeamTaskMember = (raw: unknown): TeamTaskMemberDto => {
  const m = objectOf(raw, "members[]");
  return {
    employeeId: uuidOf(m.employeeId, "employeeId"),
    firstName: stringOf(m.firstName, "firstName"),
    lastName: stringOf(m.lastName, "lastName"),
    processes: arrayOf(m.processes, "processes").map(parseTeamTaskProcess),
  };
};

const parseTeamTasks = (data: unknown): readonly TeamTaskMemberDto[] =>
  arrayOf(objectOf(data, "data").members, "members").map(parseTeamTaskMember);

/** Código de dominio de people (`PPL` + módulo + secuencial). Los transversales `PPLCOM…` no cuentan. */
const PEOPLE_CODE_PATTERN = /^PPL[A-Z]{3}[0-9]{4}$/;
const PEOPLE_COMMON_PREFIX = "PPLCOM";
const PEOPLE_VALIDATION_CODE = "PPLCOM0001";

/** Mensaje del BFF para un código de dominio de people que el catálogo aún no conoce. */
const GENERIC_PROCESS_MESSAGES: Readonly<Record<number, string>> = {
  404: "El elemento del proceso solicitado no existe o no está disponible para usted.",
  409: "La operación no es posible en el estado actual del proceso.",
  422: "La operación no cumple las reglas del proceso.",
};

/**
 * Rechazo de people que se PROPAGA (brief § 4.3: 404 → 404, 409/422 → igual, con su código), o `null`
 * si la respuesta es un fallo del servicio o del despliegue (→ 503). Nunca se copia el `message` ni los
 * `errors` de people: el mensaje es del BFF (catálogo o genérico por status).
 */
const peopleRejectionOf = (status: number, code: string | undefined): AppError | null => {
  const genericMessage = GENERIC_PROCESS_MESSAGES[status];
  if (genericMessage === undefined || code === undefined) {
    return null;
  }
  if (status === 422 && code === PEOPLE_VALIDATION_CODE) {
    return fail("VALIDATION_FAILED");
  }
  if (!PEOPLE_CODE_PATTERN.test(code) || code.startsWith(PEOPLE_COMMON_PREFIX)) {
    // Incluye `PPLCOM0006` (ruta inexistente en people: despliegue desalineado, no culpa del usuario).
    return null;
  }
  const known = Object.values(ERRORS).find(
    (definition) => definition.code === code && definition.statusCode === status,
  );
  return failWith(known ?? { code, statusCode: status, message: genericMessage });
};

interface ProcessCall<T> {
  readonly step: string;
  readonly method: "GET" | "POST" | "PUT";
  readonly url: string;
  readonly apiKey: string;
  readonly tenantId: string;
  readonly body?: Json;
  readonly retryTransient: boolean;
  readonly parse: (data: unknown) => T;
}

type ProcessOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "rejected"; readonly error: AppError };

export class PeopleInternalClient implements IPeopleInternalClient {
  private readonly baseUrl: string;

  /**
   * `internalApiKey`: clave de LECTURA de self-service hacia el proceso fusionado people (todas las
   * lecturas). `writeApiKey`: clave de ESCRITURA (la de la jornada consolidada,
   * `TIME_INTERNAL_WRITE_KEY_FILE`), SOLO para completar tareas (Lote 8.5A) y rellenar el campo de
   * una tarea `FILL_FIELD` (Lote 8.5B). `http-secrets.ts` exige que sean distintas.
   */
  constructor(
    baseUrl: string,
    private readonly internalApiKey: string,
    private readonly writeApiKey: string,
    private readonly timeoutMs: number,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async getSelfTasks(
    tenantId: string,
    employeeId: string,
  ): Promise<readonly SelfTaskInstanceDto[]> {
    return this.callProcesses({
      step: "people:getSelfTasks",
      method: "GET",
      url: `${this.baseUrl}${SELF_TASKS_PATH}?employeeId=${encodeURIComponent(employeeId)}`,
      apiKey: this.internalApiKey,
      tenantId,
      retryTransient: true,
      parse: parseSelfTasks,
    });
  }

  async completeSelfTask(
    tenantId: string,
    employeeId: string,
    taskId: string,
    note: string | null,
  ): Promise<CompletedSelfTaskDto> {
    return this.callProcesses({
      step: "people:completeSelfTask",
      method: "POST",
      url: `${this.baseUrl}${SELF_TASKS_PATH}/${encodeURIComponent(taskId)}/complete`,
      apiKey: this.writeApiKey,
      tenantId,
      body: note === null ? { employeeId } : { employeeId, note },
      retryTransient: false,
      parse: (data) => parseCompletedSelfTask(data, taskId),
    });
  }

  /**
   * Lote 8.5B (§ 4.2): `PUT …/self-tasks/:taskId/custom-field` `{ employeeId, value }` con la
   * clave de ESCRITURA y UN solo intento (escribe la ficha y completa la tarea; reintentar tras un
   * fallo ambiguo repetiría una escritura). Ni el valor ni el cuerpo llegan nunca al log: el error
   * solo lleva el paso, el status y el código de people.
   */
  async fillSelfTaskCustomField(
    tenantId: string,
    employeeId: string,
    taskId: string,
    value: SelfTaskCustomFieldValue,
  ): Promise<CompletedSelfTaskDto> {
    return this.callProcesses({
      step: "people:fillSelfTaskCustomField",
      method: "PUT",
      url: `${this.baseUrl}${SELF_TASKS_PATH}/${encodeURIComponent(taskId)}/custom-field`,
      apiKey: this.writeApiKey,
      tenantId,
      body: { employeeId, value: Array.isArray(value) ? [...value] : value },
      retryTransient: false,
      parse: (data) => parseCompletedSelfTask(data, taskId),
    });
  }

  async getTeamTasks(
    tenantId: string,
    managerEmployeeId: string,
  ): Promise<readonly TeamTaskMemberDto[]> {
    return this.callProcesses({
      step: "people:getTeamTasks",
      method: "GET",
      url:
        `${this.baseUrl}${TEAM_TASKS_PATH}` +
        `?managerEmployeeId=${encodeURIComponent(managerEmployeeId)}`,
      apiKey: this.internalApiKey,
      tenantId,
      retryTransient: true,
      parse: parseTeamTasks,
    });
  }

  /**
   * Llamada de procesos: éxito → valor parseado (estricto); rechazo de dominio → su `AppError`
   * propagado; cualquier otra cosa → 503 `SSVSLF0002`. El log solo lleva el paso, el status y el
   * motivo técnico (campo roto o código de people), nunca el cuerpo.
   */
  private async callProcesses<T>(spec: ProcessCall<T>): Promise<T> {
    const attempt = async (): Promise<ProcessOutcome<T>> => {
      const headers: Record<string, string> = {
        "x-service-name": SERVICE_SLUG,
        "x-internal-api-key": spec.apiKey,
        "x-tenant-id": spec.tenantId,
      };
      if (spec.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const response = await fetchOnce({
        url: spec.url,
        method: spec.method,
        headers,
        body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
        timeoutMs: this.timeoutMs,
      });
      const body = (await safeJson(response)) as Json | null;
      if (response.status === 200) {
        if (body === null || typeof body !== "object" || !("data" in body)) {
          throw new UpstreamError(`${spec.step}: 200 sin data.`, false, 200);
        }
        try {
          return { kind: "ok", value: spec.parse(body.data) };
        } catch (error) {
          if (error instanceof ContractViolation) {
            // El NOMBRE del campo, nunca su valor (podría ser un título o una descripción).
            throw new UpstreamError(`${spec.step}: contrato roto en ${error.message}.`, false, 200);
          }
          throw error;
        }
      }
      const code = typeof body?.code === "string" ? body.code : undefined;
      const rejection = peopleRejectionOf(response.status, code);
      if (rejection !== null) {
        return { kind: "rejected", error: rejection };
      }
      throw new UpstreamError(
        `${spec.step}: people respondió ${String(response.status)}` +
          `${code !== undefined && PEOPLE_CODE_PATTERN.test(code) ? ` (${code})` : ""}.`,
        isRetryableStatus(response.status),
        response.status,
      );
    };

    let outcome: ProcessOutcome<T>;
    try {
      outcome = spec.retryTransient
        ? await withTransientRetry(rootLogger(), spec.step, attempt)
        : await attempt();
    } catch (error) {
      log.error("people no pudo atender la llamada interna de procesos.", {
        step: spec.step,
        status: error instanceof UpstreamError ? error.status : undefined,
        reason: error instanceof UpstreamError ? error.message : undefined,
      });
      throw fail("SELF_UPSTREAM_UNAVAILABLE");
    }
    if (outcome.kind === "rejected") {
      throw outcome.error;
    }
    return outcome.value;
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
