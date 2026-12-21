/**
 * DTO de las tareas de procesos del portal (Lote 8.5A, brief común § 4.2 y § 4.3): «Mis tareas»
 * (`GET /me/tasks`, `POST /me/tasks/:taskId/complete`) y «Mi equipo» (`GET /me/team-tasks`).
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
  IsBoolean,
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
} from "class-validator";

import { Doc } from "../../../../shared/application/dto-docs";
import {
  PROCESS_COMPLETION_RULES,
  PROCESS_INSTANCE_STATUSES,
  PROCESS_KINDS,
  PROCESS_SLOT_TYPES,
  PROCESS_TASK_STATUSES,
  type ProcessCompletionRule,
  type ProcessInstanceStatus,
  type ProcessKind,
  type ProcessSlotType,
  type ProcessTaskStatus,
} from "../ports/people-internal-client.port";
import { CONTROL_EXCEPT_NEWLINES, IsCleanText } from "./self-portal-signatures.dto";

/** Nota de cierre: ≤ 500 caracteres tras recortar (columna `completion_note`, brief § 1). */
export const TASK_COMPLETION_NOTE_MAX_LENGTH = 500;
const NOTE_MESSAGE = `note debe ser un texto de como mucho ${String(TASK_COMPLETION_NOTE_MAX_LENGTH)} caracteres, sin caracteres de control salvo saltos de línea.`;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const KIND_VALUES = PROCESS_KINDS as unknown as string[];
const TASK_STATUS_VALUES = PROCESS_TASK_STATUSES as unknown as string[];
const INSTANCE_STATUS_VALUES = PROCESS_INSTANCE_STATUSES as unknown as string[];
const SLOT_TYPE_VALUES = PROCESS_SLOT_TYPES as unknown as string[];
const COMPLETION_RULE_VALUES = PROCESS_COMPLETION_RULES as unknown as string[];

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

// ───────────────────────────── Respuestas ─────────────────────────────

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
