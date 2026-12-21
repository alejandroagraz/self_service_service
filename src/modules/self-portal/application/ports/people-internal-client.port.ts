/**
 * Puerto saliente de LECTURA de confianza hacia `people` por el CANAL trusted-service (per-caller key,
 * NO reenvía el token del usuario). Distinto del `IPeopleClient` pass-through (ese reenvía el Bearer
 * del usuario para `/employees/me`): estas rutas internas (`/api/v1/people/internal/*`) NO llevan
 * token de usuario y se autentican con `X-Service-Name` + `X-Internal-Api-Key` + `X-Tenant-Id`.
 *
 * Hoy el proceso fusionado `people` sirve los tres dominios (people/time/absences) y valida TODAS sus
 * rutas internas contra la ÚNICA clave de lectura per-caller de `self-service`; por eso se reutiliza la
 * misma clave que ya usan los demás clientes de confianza (ver `container/index.ts`).
 *
 * - `getCelebrations`: próximos cumpleaños y aniversarios del tenant (vista de equipo). PRIMARIO de
 *   `GET /me/celebrations`.
 * - `getTeamStatus`: estado del equipo del manager hoy (quién no fichó / quién está ausente). PRIMARIO
 *   de `GET /me/team-status`.
 * - `getSelfCustomFields`: campos personalizados `visibility = SELF` con valor de UNA ficha (Lote 8.1,
 *   D-8-10, brief § 4.7). PRIMARIO de `GET /me/custom-fields`. El `employeeId` lo resuelve SIEMPRE el
 *   BFF vía people (`/employees/me` con el token del usuario), nunca llega del cliente.
 *
 * - `getSelfTasks` / `completeSelfTask` / `getTeamTasks`: «Mis tareas» y «Mi equipo» de los procesos
 *   de onboarding/offboarding (Lote 8.5A, brief común § 4.2). El `employeeId` (o `managerEmployeeId`)
 *   lo resuelve SIEMPRE el BFF vía people (`/employees/me` con el token del usuario). `completeSelfTask`
 *   es la ÚNICA escritura del puerto y viaja con la clave de ESCRITURA de self-service hacia people
 *   (la misma de la jornada consolidada, `TIME_INTERNAL_WRITE_KEY_FILE`), nunca con la de lectura.
 *
 * Las lecturas históricas (celebraciones, equipo, campos) traducen cualquier fallo a
 * `SELF_UPSTREAM_UNAVAILABLE`: no es culpa del usuario. Las tres de procesos, además, propagan los
 * rechazos 404/409/422 de people con su MISMO código y status (brief § 4.3; ver el cliente). La clave
 * NUNCA se escribe en logs ni errores.
 */
export type CelebrationType = "BIRTHDAY" | "WORK_ANNIVERSARY";

export interface CelebrationDto {
  readonly employeeId: string;
  readonly fullName: string;
  /** Nombre del departamento resuelto, o `""` si no se pudo resolver. */
  readonly departmentName: string;
  readonly type: CelebrationType;
  /** Mes de la celebración (1..12). */
  readonly month: number;
  /** Día de la celebración (1..31). */
  readonly day: number;
  /** Próxima ocurrencia `AAAA-MM-DD` (el año es el de la CELEBRACIÓN, nunca el de nacimiento). */
  readonly date: string;
  /** Años de empresa (aniversario); `null` para cumpleaños (no se expone la edad). */
  readonly years: number | null;
}

export interface TeamMemberDto {
  readonly employeeId: string;
  readonly fullName: string;
}

export interface AbsentTeamMemberDto {
  readonly employeeId: string;
  readonly fullName: string;
  /** Categoría de la ausencia (p. ej. `VACATION_LOTTT`). */
  readonly category: string;
  readonly startDate: string;
  readonly endDate: string;
  /** Día de regreso previsto (`AAAA-MM-DD`). */
  readonly returnDate: string;
}

export interface TeamStatusDto {
  readonly managerEmployeeId: string;
  /** Fecha civil evaluada (`AAAA-MM-DD`). */
  readonly date: string;
  readonly teamSize: number;
  readonly notCheckedIn: readonly TeamMemberDto[];
  readonly absentToday: readonly AbsentTeamMemberDto[];
}

/** Tipos de campo personalizado de people (brief Lote 8.1 § 4.1). */
export const CUSTOM_FIELD_TYPES = [
  "TEXT",
  "LONG_TEXT",
  "NUMBER",
  "DATE",
  "BOOLEAN",
  "SELECT",
  "MULTI_SELECT",
] as const;

export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

/** Valor tipado: DATE = `AAAA-MM-DD`; NUMBER = número; MULTI_SELECT = lista de valores de opción. */
export type CustomFieldValue = string | number | boolean | readonly string[] | null;

/** Campo personalizado visible para el propio empleado (`visibility = SELF`), con su valor. */
export interface SelfCustomFieldDto {
  readonly key: string;
  readonly label: string;
  readonly type: CustomFieldType;
  readonly value: CustomFieldValue;
  /** Texto para mostrar resuelto por people (etiquetas de opción, «Sí»/«No», fecha ISO, texto). */
  readonly displayValue: string;
}

// ───────────────────────────── Procesos (Lote 8.5A) ─────────────────────────────

export const PROCESS_KINDS = ["ONBOARDING", "OFFBOARDING", "CUSTOM"] as const;
export type ProcessKind = (typeof PROCESS_KINDS)[number];

export const PROCESS_TASK_STATUSES = ["OPEN", "COMPLETED", "CANCELLED"] as const;
export type ProcessTaskStatus = (typeof PROCESS_TASK_STATUSES)[number];

export const PROCESS_INSTANCE_STATUSES = ["ACTIVE", "COMPLETED", "CANCELLED"] as const;
export type ProcessInstanceStatus = (typeof PROCESS_INSTANCE_STATUSES)[number];

export const PROCESS_SLOT_TYPES = ["SUBJECT", "MANAGER", "EMPLOYEE", "POOL"] as const;
export type ProcessSlotType = (typeof PROCESS_SLOT_TYPES)[number];

export const PROCESS_COMPLETION_RULES = ["ANY", "ALL"] as const;
export type ProcessCompletionRule = (typeof PROCESS_COMPLETION_RULES)[number];

/** Sujeto del proceso tal como lo ve un responsable (nombre, apellido y departamento, § 3.4). */
export interface SelfTaskSubjectDto {
  readonly employeeId: string;
  readonly firstName: string;
  readonly lastName: string;
  /** `null` si la ficha no tiene departamento. */
  readonly departmentName: string | null;
}

/** Tarea liberada donde el empleado resuelve al menos un hueco. */
export interface SelfTaskDto {
  readonly taskId: string;
  readonly title: string;
  readonly description: string | null;
  /** `AAAA-MM-DD` (fecha civil de Caracas). */
  readonly dueOn: string;
  readonly status: ProcessTaskStatus;
  /** Huecos por los que el empleado resuelve (1..4 tipos distintos). */
  readonly slotTypes: readonly ProcessSlotType[];
  readonly completionRule: ProcessCompletionRule;
  readonly overdue: boolean;
}

/** Tareas del empleado agrupadas por instancia de proceso. */
export interface SelfTaskInstanceDto {
  readonly instanceId: string;
  readonly kind: ProcessKind;
  readonly subject: SelfTaskSubjectDto;
  readonly tasks: readonly SelfTaskDto[];
}

/** Resultado de completar una tarea propia. */
export interface CompletedSelfTaskDto {
  readonly taskId: string;
  readonly status: ProcessTaskStatus;
  readonly instanceStatus: ProcessInstanceStatus;
}

/** Avance de un proceso de un reporte directo («Mi equipo», § 3.4): sin títulos de tareas ajenas. */
export interface TeamTaskProcessDto {
  readonly instanceId: string;
  readonly kind: ProcessKind;
  /** 0..100. */
  readonly progressPercent: number;
  readonly overdueTasks: number;
  /** `AAAA-MM-DD`, o `null` si no queda ninguna tarea abierta con vencimiento. */
  readonly nextDueOn: string | null;
}

/** Reporte directo `ACTIVE` con sus procesos visibles para el supervisor. */
export interface TeamTaskMemberDto {
  readonly employeeId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly processes: readonly TeamTaskProcessDto[];
}

export interface IPeopleInternalClient {
  /** `windowDays` opcional: si se omite, `people` aplica su default (30 días). */
  getCelebrations(tenantId: string, windowDays?: number): Promise<readonly CelebrationDto[]>;
  /** `date` en formato `AAAA-MM-DD` (obligatorio para el contrato interno de `people`). */
  getTeamStatus(tenantId: string, managerEmployeeId: string, date: string): Promise<TeamStatusDto>;
  /** Campos `SELF` con valor de la ficha `employeeId`, en el orden (`position`) que fija people. */
  getSelfCustomFields(tenantId: string, employeeId: string): Promise<readonly SelfCustomFieldDto[]>;
  /** Tareas liberadas donde `employeeId` resuelve, agrupadas por instancia (orden de people). */
  getSelfTasks(tenantId: string, employeeId: string): Promise<readonly SelfTaskInstanceDto[]>;
  /**
   * Completa la tarea `taskId` en nombre de `employeeId` (people revalida que resuelve un hueco
   * abierto). `note` ya recortada; `null` = sin nota. Clave de ESCRITURA, un solo intento.
   */
  completeSelfTask(
    tenantId: string,
    employeeId: string,
    taskId: string,
    note: string | null,
  ): Promise<CompletedSelfTaskDto>;
  /** Procesos de los reportes directos `ACTIVE` de `managerEmployeeId` (orden de people). */
  getTeamTasks(tenantId: string, managerEmployeeId: string): Promise<readonly TeamTaskMemberDto[]>;
}
