/**
 * DTO de las encuestas eNPS del portal (GAP-048, Lote 4.6B, contrato compartido 4).
 *
 * Las clases de PETICIÓN se validan con `validateDto` (`whitelist` + `forbidNonWhitelisted`): un
 * `employeeId` o cualquier campo no declarado → 422 `SSVCOM0001` y talent no se llama. El empleado sale
 * SIEMPRE del principal verificado (perfil de people).
 *
 * Anonimato (D-5, C-69): los mensajes de validación son textos FIJOS; nunca citan el valor recibido
 * (ni `$value` de class-validator), así que un comentario o una puntuación inválidos no llegan al log
 * del `errorHandler` ni a la respuesta.
 *
 * Las de RESPUESTA existen solo para generar el OpenAPI (DEC-16 = A); nunca se instancian.
 */
import { Transform } from "class-transformer";
import {
  IsBoolean,
  IsDefined,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";

import { Doc } from "../../../../shared/application/dto-docs";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SCORE_MESSAGE = "score debe ser un entero entre 0 y 10.";
/** Largo máximo del comentario libre (contrato compartido 3/4), tras recortar espacios. */
export const ENPS_COMMENT_MAX_LENGTH = 500;
const COMMENT_MESSAGE = `comment debe ser un texto de como mucho ${String(ENPS_COMMENT_MAX_LENGTH)} caracteres.`;

/** Recorta los espacios de un texto; cualquier otro tipo pasa tal cual (lo rechaza `IsString`). */
const trimmed = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? value.trim() : value;

// ───────────────────────────── Peticiones ─────────────────────────────

/** Parámetros de `POST /me/enps/:campaignId` (422 si no es un UUID). */
export class EnpsCampaignParamsDto {
  @IsUUID(undefined, { message: "campaignId debe ser un UUID." })
  campaignId!: string;
}

/** Cuerpo de `POST /me/enps/:campaignId`: puntuación 0–10 y comentario opcional anónimo. */
export class SubmitEnpsResponseRequestDto {
  @IsDefined({ message: SCORE_MESSAGE })
  @IsInt({ message: SCORE_MESSAGE })
  @Min(0, { message: SCORE_MESSAGE })
  @Max(10, { message: SCORE_MESSAGE })
  @Doc({ description: "Probabilidad de recomendar la empresa: entero 0–10." })
  score!: number;

  @IsOptional()
  @Transform(trimmed)
  @IsString({ message: COMMENT_MESSAGE })
  @MaxLength(ENPS_COMMENT_MAX_LENGTH, { message: COMMENT_MESSAGE })
  @Doc({
    nullable: true,
    description:
      "Opcional, anónimo. Se recortan los espacios; vacío o null = sin comentario. Máximo 500 caracteres tras recortar.",
  })
  comment?: string | null;
}

// ───────────────────────────── Respuestas ─────────────────────────────

/** Campaña pendiente de responder (contrato compartido 3: `{ id, title, startsOn, endsOn }`). */
export class PendingEnpsCampaignDto {
  @IsUUID()
  readonly id!: string;

  @IsString()
  @MinLength(1)
  readonly title!: string;

  @Matches(DATE_PATTERN)
  @Doc({ format: "date", description: "Inicio de la ventana (AAAA-MM-DD, VET)." })
  readonly startsOn!: string;

  @Matches(DATE_PATTERN)
  @Doc({ format: "date", description: "Fin de la ventana, inclusive (AAAA-MM-DD, VET)." })
  readonly endsOn!: string;
}

/** `GET /me/enps`. */
export class MyPendingEnpsDto {
  @Doc({
    nested: () => PendingEnpsCampaignDto,
    each: true,
    description:
      "Campañas abiertas, en ventana y sin respuesta del empleado (orden endsOn ASC). Vacía si el empleado no está activo.",
  })
  readonly campaigns!: PendingEnpsCampaignDto[];
}

/** Respuesta 201 de `POST /me/enps/:campaignId`. */
export class SubmittedEnpsResponseDto {
  @IsBoolean()
  @Doc({ description: "Siempre true: la respuesta quedó registrada de forma anónima." })
  readonly submitted!: boolean;
}
