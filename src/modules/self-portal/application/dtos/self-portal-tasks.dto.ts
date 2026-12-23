/**
 * DTO de las tareas de procesos del portal (Lote 8.5A, brief común § 4.2 y § 4.3): «Mis tareas»
 * (`GET /me/tasks`, `POST /me/tasks/:taskId/complete`, y desde el Lote 8.5B
 * `PUT /me/tasks/:taskId/custom-field`) y «Mi equipo» (`GET /me/team-tasks`).
 * Respuestas en camelCase, con el envelope del repo.
 *
 * Las clases de PETICIÓN se validan con `validateDto` (`whitelist` + `forbidNonWhitelisted`): un
 * `employeeId` o cualquier campo no declarado → 422 `SSVCOM0001` y people no se llama. El empleado sale
 * SIEMPRE del perfil de people resuelto con el token del usuario.
 *
 * Los mensajes de validación son textos FIJOS: nunca citan el valor recibido, así que una nota inválida
 * no llega al log del `errorHandler` ni a la respuesta.
 *
 * Las de RESPUESTA existen solo para generar el OpenAPI (DEC-16 = A); nunca se instancian.
 */
import { Transform } from "class-transformer";
import {
  Allow,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
} from "class-validator";
import { JSONSchema } from "class-validator-jsonschema";

import { Doc } from "../../../../shared/application/dto-docs";
import {
  CUSTOM_FIELD_TYPES,
  PROCESS_COMPLETION_RULES,
  PROCESS_INSTANCE_STATUSES,
  PROCESS_KINDS,
  PROCESS_SLOT_TYPES,
  PROCESS_TASK_KINDS,
  PROCESS_TASK_STATUSES,
  type CustomFieldType,
  type ProcessCompletionRule,
  type ProcessInstanceStatus,
  type ProcessKind,
  type ProcessSlotType,
  type ProcessTaskKind,
  type ProcessTaskStatus,
  type SelfTaskCustomFieldValue,
} from "../ports/people-internal-client.port";
import {
  CONTROL_EXCEPT_NEWLINES,
  IsCleanText,
  isWellFormedText,
} from "./self-portal-signatures.dto";

/** Nota de cierre: ≤ 500 caracteres tras recortar (columna `completion_note`, brief § 1). */
export const TASK_COMPLETION_NOTE_MAX_LENGTH = 500;
const NOTE_MESSAGE = `note debe ser un texto de como mucho ${String(TASK_COMPLETION_NOTE_MAX_LENGTH)} caracteres, sin caracteres de control salvo saltos de línea.`;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const KIND_VALUES = PROCESS_KINDS as unknown as string[];
const TASK_STATUS_VALUES = PROCESS_TASK_STATUSES as unknown as string[];
const INSTANCE_STATUS_VALUES = PROCESS_INSTANCE_STATUSES as unknown as string[];
const SLOT_TYPE_VALUES = PROCESS_SLOT_TYPES as unknown as string[];
const COMPLETION_RULE_VALUES = PROCESS_COMPLETION_RULES as unknown as string[];
const TASK_KIND_VALUES = PROCESS_TASK_KINDS as unknown as string[];
const CUSTOM_FIELD_TYPE_VALUES = CUSTOM_FIELD_TYPES as unknown as string[];

/**
 * Cotas del `value` de `PUT /me/tasks/:taskId/custom-field` (Lote 8.5B). Son las ENVOLVENTES de
 * people (`custom-field.ts`: `LONG_TEXT_MAX_LENGTH` 2000, `MAX_MULTI_SELECT_VALUES` 50 y valores de
 * opción de hasta 64): el BFF solo descarta lo que people rechazaría de todas formas; el tipo
 * concreto, las opciones válidas y `required` los decide people (422 `PPLCFD0007`).
 */
export const TASK_FIELD_TEXT_MAX_LENGTH = 2000;
export const TASK_FIELD_MAX_VALUES = 50;
export const TASK_FIELD_OPTION_MAX_LENGTH = 64;
const VALUE_MESSAGE =
  `value debe ser un texto (≤ ${String(TASK_FIELD_TEXT_MAX_LENGTH)}), un número, un booleano o ` +
  `una lista de hasta ${String(TASK_FIELD_MAX_VALUES)} valores de opción; null no se admite.`;

/** ¿`value` es admisible para rellenar un campo? Nunca `null` (desde el portal no se borra). */
export const isTaskFieldValue = (value: unknown): value is SelfTaskCustomFieldValue => {
  if (typeof value === "string") {
    return (
      value.length <= TASK_FIELD_TEXT_MAX_LENGTH &&
      isWellFormedText(value) &&
      !CONTROL_EXCEPT_NEWLINES.test(value)
    );
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value === "boolean") {
    return true;
  }
  return (
    Array.isArray(value) &&
    value.length <= TASK_FIELD_MAX_VALUES &&
    value.every(
      (option) =>
        typeof option === "string" &&
        option.length > 0 &&
        option.length <= TASK_FIELD_OPTION_MAX_LENGTH &&
        isWellFormedText(option) &&
        !CONTROL_EXCEPT_NEWLINES.test(option),
    )
  );
};

/** Nota recortada; vacía o `null` = sin nota. */
const trimmedOrNull = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  return text.length === 0 ? null : text;
};

// ───────────────────────────── Peticiones ─────────────────────────────

/** Parámetros de `POST /me/tasks/:taskId/complete` (422 si no es un UUID). */
export class MyTaskParamsDto {
  @IsUUID(undefined, { message: "taskId debe ser un UUID." })
  taskId!: string;
}

/** Cuerpo de `POST /me/tasks/:taskId/complete`: nota opcional de texto plano. */
export class CompleteMyTaskRequestDto {
  @IsOptional()
  @Transform(trimmedOrNull)
  @IsString({ message: NOTE_MESSAGE })
  @MaxLength(TASK_COMPLETION_NOTE_MAX_LENGTH, { message: NOTE_MESSAGE })
  @IsCleanText(CONTROL_EXCEPT_NEWLINES, { message: NOTE_MESSAGE })
  @Doc({
    nullable: true,
    description:
      "Nota de cierre opcional, texto plano (≤ 500 tras recortar; vacía o null = sin nota). Solo la guarda people; nunca se registra.",
  })
  note?: string | null;
}

/**
 * Cuerpo de `PUT /me/tasks/:taskId/custom-field` (Lote 8.5B): SOLO `value`. `null` se rechaza aquí
 * con 422 `SSVCOM0001` sin llamar a people (people también lo rechazaría con 422 `PPLPRC0013`: no se
 * gasta una escritura ni cupo del cubo `svc:self-service` en un cuerpo que se sabe inválido). El
 * mensaje es fijo y nunca cita el valor.
 */
export class FillMyTaskCustomFieldRequestDto {
  // `@Allow` registra la propiedad sin derivar tipo; el esquema (unión) lo fija `@JSONSchema`. Un
  // solo `JSONSchema` en la propiedad: no lleva `@Doc`.
  @Allow()
  @IsDefined({ message: VALUE_MESSAGE })
  @ValidateBy(
    { name: "isTaskFieldValue", validator: { validate: isTaskFieldValue } },
    { message: VALUE_MESSAGE },
  )
  @JSONSchema({
    description:
      "Valor del campo según su type: TEXT, LONG_TEXT, SELECT y DATE (AAAA-MM-DD) → texto; NUMBER → número; BOOLEAN → booleano; MULTI_SELECT → lista de valores de opción. null no se admite (→ 422 SSVCOM0001). Nunca se registra.",
    anyOf: [
      { type: "string", maxLength: TASK_FIELD_TEXT_MAX_LENGTH },
      { type: "number" },
      { type: "boolean" },
      {
        type: "array",
        maxItems: TASK_FIELD_MAX_VALUES,
        items: { type: "string", minLength: 1, maxLength: TASK_FIELD_OPTION_MAX_LENGTH },
      },
    ],
  })
  value!: SelfTaskCustomFieldValue;
}

// ───────────────────────────── Respuestas ─────────────────────────────

/** Opción activa de un campo `SELECT`/`MULTI_SELECT`. */
export class MyTaskCustomFieldOptionDto {
  @IsString()
  @Doc({ description: "Valor que se envía en value al rellenar." })
  readonly value!: string;

  @IsString()
  readonly label!: string;
}

/** Campo personalizado que pide una tarea `FILL_FIELD` (definición `SELF` no sensible). */
export class MyTaskCustomFieldDto {
  @IsUUID()
  readonly definitionId!: string;

  @IsString()
  @Doc({ description: "Clave estable de la definición." })
  readonly key!: string;

  @IsString()
  readonly label!: string;

  @IsIn(CUSTOM_FIELD_TYPE_VALUES)
  readonly type!: CustomFieldType;

  @IsBoolean()
  readonly required!: boolean;

  @Doc({
    nested: () => MyTaskCustomFieldOptionDto,
    each: true,
    description: "Opciones de SELECT/MULTI_SELECT (≥ 1); vacía en el resto de tipos.",
  })
  readonly options!: MyTaskCustomFieldOptionDto[];
}

/** Sujeto del proceso visto por un responsable. */
export class MyTaskSubjectDto {
  @IsUUID()
  readonly employeeId!: string;

  @IsString()
  readonly firstName!: string;

  @IsString()
  readonly lastName!: string;

  @IsString()
  @Doc({ nullable: true, description: "Departamento del sujeto; null si no tiene." })
  readonly departmentName!: string | null;
}

/** Tarea liberada donde el empleado resuelve al menos un hueco. */
export class MyTaskDto {
  @IsUUID()
  @Doc({ description: "Id de la tarea; es el :taskId de POST /me/tasks/:taskId/complete." })
  readonly taskId!: string;

  @IsString()
  readonly title!: string;

  @IsString()
  @Doc({ nullable: true, description: "Descripción en texto plano; null si no tiene." })
  readonly description!: string | null;

  @Matches(DATE_PATTERN)
  @Doc({ format: "date", description: "Vencimiento (AAAA-MM-DD, fecha civil de Caracas)." })
  readonly dueOn!: string;

  @IsIn(TASK_STATUS_VALUES)
  readonly status!: ProcessTaskStatus;

  @IsIn(SLOT_TYPE_VALUES, { each: true })
  @Doc({
    description: `Huecos por los que el empleado resuelve la tarea: ${SLOT_TYPE_VALUES.join(" | ")}.`,
  })
  readonly slotTypes!: ProcessSlotType[];

  @IsIn(COMPLETION_RULE_VALUES)
  @Doc({ description: "ANY: basta un responsable; ALL: cada hueco debe completarse." })
  readonly completionRule!: ProcessCompletionRule;

  @IsBoolean()
  @Doc({ description: "true si la tarea sigue abierta y su vencimiento ya pasó." })
  readonly overdue!: boolean;

  @IsIn(TASK_KIND_VALUES)
  @Doc({
    description:
      "Lote 8.5B. MANUAL: se completa con POST …/complete. FILL_FIELD: se completa al rellenar el campo con PUT …/custom-field. SIGNATURE/DELIVERY: se completan solas al firmar o acusar el documento vinculado (desde «Mis firmas»/«Mis documentos»); POST …/complete responde 404 PPLPRC0002 para cualquier tipo distinto de MANUAL.",
  })
  readonly taskKind!: ProcessTaskKind;

  @Doc({
    nested: () => MyTaskCustomFieldDto,
    nullable: true,
    description: "Campo a rellenar: presente solo en FILL_FIELD; null en los demás tipos.",
  })
  readonly customField!: MyTaskCustomFieldDto | null;

  @IsBoolean()
  @Doc({
    nullable: true,
    description:
      "SIGNATURE/DELIVERY: true si RRHH ya vinculó la solicitud de firma o la distribución; null en MANUAL y FILL_FIELD.",
  })
  readonly linked!: boolean | null;
}

/** Tareas del empleado de una instancia de proceso. */
export class MyTaskInstanceDto {
  @IsUUID()
  readonly instanceId!: string;

  @IsIn(KIND_VALUES)
  readonly kind!: ProcessKind;

  @Doc({ nested: () => MyTaskSubjectDto })
  readonly subject!: MyTaskSubjectDto;

  @Doc({ nested: () => MyTaskDto, each: true })
  readonly tasks!: MyTaskDto[];
}

/** `GET /me/tasks`. */
export class MyTasksViewDto {
  @Doc({
    nested: () => MyTaskInstanceDto,
    each: true,
    description: "Tareas liberadas del empleado agrupadas por proceso, en el orden de people.",
  })
  readonly instances!: MyTaskInstanceDto[];
}

/** `POST /me/tasks/:taskId/complete`. */
export class CompletedMyTaskDto {
  @IsUUID()
  readonly taskId!: string;

  @IsIn(TASK_STATUS_VALUES)
  @Doc({
    description:
      "COMPLETED, u OPEN si la regla es ALL y aún quedan huecos de otros responsables por completar.",
  })
  readonly status!: ProcessTaskStatus;

  @IsIn(INSTANCE_STATUS_VALUES)
  @Doc({ description: "Estado del proceso tras la acción (COMPLETED si era la última tarea)." })
  readonly instanceStatus!: ProcessInstanceStatus;
}

/** Avance de un proceso de un reporte directo. */
export class MyTeamProcessDto {
  @IsUUID()
  readonly instanceId!: string;

  @IsIn(KIND_VALUES)
  readonly kind!: ProcessKind;

  @IsNumber()
  @Min(0)
  @Max(100)
  @Doc({ description: "Avance 0–100 (tareas canceladas fuera)." })
  readonly progressPercent!: number;

  @IsInt()
  @Min(0)
  @Doc({ description: "Tareas abiertas vencidas." })
  readonly overdueTasks!: number;

  @Matches(DATE_PATTERN)
  @Doc({
    format: "date",
    nullable: true,
    description: "Próximo vencimiento de una tarea abierta (AAAA-MM-DD); null si no hay.",
  })
  readonly nextDueOn!: string | null;
}

/** Reporte directo `ACTIVE` con sus procesos visibles. */
export class MyTeamMemberTasksDto {
  @IsUUID()
  readonly employeeId!: string;

  @IsString()
  readonly firstName!: string;

  @IsString()
  readonly lastName!: string;

  @Doc({ nested: () => MyTeamProcessDto, each: true })
  readonly processes!: MyTeamProcessDto[];
}

/** `GET /me/team-tasks`. */
export class MyTeamTasksViewDto {
  @Doc({
    nested: () => MyTeamMemberTasksDto,
    each: true,
    description:
      "Reportes directos ACTIVE del supervisor con el avance de sus procesos (offboarding solo desde la liberación de la primera tarea del supervisor). Sin títulos de tareas ajenas.",
  })
  readonly members!: MyTeamMemberTasksDto[];
}
