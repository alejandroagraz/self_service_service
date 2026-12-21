/**
 * DTO de la firma electrónica del portal (Lote 8.4A, brief común § 2.3 y § 2.6).
 *
 * Las rutas `/me/signatures…` son ESPEJO de las internas de documents (§ 2.6): cuerpos y respuestas en
 * snake_case, como el resto del contrato de firma (§ 2.3–2.5), no en el camelCase del resto del BFF.
 *
 * Las clases de PETICIÓN se validan con `validateDto` (`whitelist` + `forbidNonWhitelisted`): un
 * `employee_id`, un `user_id` o cualquier campo no declarado → 422 `SSVCOM0001` y documents no se
 * llama. El empleado sale del perfil de people y el usuario de la sesión verificada (nunca del cliente).
 *
 * Los mensajes de validación son textos FIJOS: nunca citan el valor recibido, así que un código OTP, un
 * nombre tecleado o un comentario inválidos no llegan al log del `errorHandler` ni a la respuesta.
 *
 * Las de RESPUESTA existen solo para generar el OpenAPI (DEC-16 = A); nunca se instancian.
 */
import { Transform } from "class-transformer";
import {
  IsDefined,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateBy,
  type ValidationOptions,
} from "class-validator";

import { Doc } from "../../../../shared/application/dto-docs";
import {
  SIGNATURE_DECLINE_REASONS,
  SIGNATURE_REQUEST_STATUSES,
  SIGNATURE_ROUTINGS,
  SIGNATURE_SCOPES,
  SIGNATURE_SIGNER_ROLES,
  SIGNATURE_SIGNER_STATUSES,
  STEP_UP_METHODS,
  type SignatureDeclineReason,
  type SignatureRequestStatus,
  type SignatureRouting,
  type SignatureScope,
  type SignatureSignerRole,
  type SignatureSignerStatus,
  type StepUpMethod,
} from "../ports/documents-client.port";

/** Nombre tecleado: 1–200 caracteres tras recortar (columna `typed_name` varchar(200)). */
export const TYPED_NAME_MAX_LENGTH = 200;
/** Comentario de rechazo: ≤ 500 caracteres tras recortar (columna `decline_comment` varchar(500)). */
export const DECLINE_COMMENT_MAX_LENGTH = 500;
/** Código de step-up: exactamente 6 dígitos ASCII (§ 2.1). */
const STEP_UP_CODE_PATTERN = /^[0-9]{6}$/;
/** Cursor opaco de documents (base64url, ≤ 512). */
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

const SCOPE_VALUES = SIGNATURE_SCOPES as unknown as string[];
const ROLE_VALUES = SIGNATURE_SIGNER_ROLES as unknown as string[];
const SIGNER_STATUS_VALUES = SIGNATURE_SIGNER_STATUSES as unknown as string[];
const REQUEST_STATUS_VALUES = SIGNATURE_REQUEST_STATUSES as unknown as string[];
const ROUTING_VALUES = SIGNATURE_ROUTINGS as unknown as string[];
const REASON_VALUES = SIGNATURE_DECLINE_REASONS as unknown as string[];
const METHOD_VALUES = STEP_UP_METHODS as unknown as string[];

const CODE_MESSAGE = "code debe tener exactamente 6 dígitos.";
const CHALLENGE_MESSAGE = "challenge_id debe ser un UUID.";
const TYPED_NAME_MESSAGE = `typed_name debe ser un texto de 1 a ${String(TYPED_NAME_MAX_LENGTH)} caracteres, sin caracteres de control.`;
const REASON_MESSAGE = `reason_code debe ser uno de: ${REASON_VALUES.join(", ")}.`;
const COMMENT_MESSAGE = `comment debe ser un texto de como mucho ${String(DECLINE_COMMENT_MAX_LENGTH)} caracteres, sin caracteres de control salvo saltos de línea.`;

/** Surrogate UTF-16 sin pareja (texto mal formado, C2-3: `!str.isWellFormed()` → rechazo). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Caracteres de control Unicode (`\p{Cc}`). */
const CONTROL_CHARACTER = /\p{Cc}/u;
/** Controles salvo `\n` y `\r` (un comentario puede tener varias líneas). */
export const CONTROL_EXCEPT_NEWLINES = /[^\P{Cc}\n\r]/u;

export const isWellFormedText = (value: string): boolean => !LONE_SURROGATE.test(value);

/** Texto bien formado (C2-3) y sin los caracteres de control indicados. Mensaje fijo. */
export const IsCleanText = (
  forbidden: RegExp,
  validationOptions: ValidationOptions,
): PropertyDecorator =>
  ValidateBy(
    {
      name: "isCleanText",
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === "string" && isWellFormedText(value) && !forbidden.test(value),
      },
    },
    validationOptions,
  );

/** Recorta los espacios de un texto; cualquier otro tipo pasa tal cual (lo rechaza `IsString`). */
const trimmed = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? value.trim() : value;

/** Comentario recortado; vacío o `null` = sin comentario. */
const trimmedOrNull = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  return text.length === 0 ? null : text;
};

// ───────────────────────────── Peticiones ─────────────────────────────

/** Query de `GET /me/signatures`. Cualquier otro parámetro (p. ej. `employee_id`) → 422. */
export class MySignaturesQueryDto {
  @IsOptional()
  @IsIn(SCOPE_VALUES, { message: `scope debe ser uno de: ${SCOPE_VALUES.join(", ")}.` })
  @Doc({
    description:
      "pending (por defecto): solicitudes en curso en las que participo; history: las terminadas.",
  })
  scope?: SignatureScope;

  @IsOptional()
  @Matches(CURSOR_PATTERN, { message: "cursor no es válido." })
  @Doc({ description: "Cursor opaco devuelto como next_cursor por la página anterior." })
  cursor?: string;
}

/** Parámetros de `/me/signatures/:signerId…` (422 si no es un UUID). */
export class MySignatureParamsDto {
  @IsUUID(undefined, { message: "signerId debe ser un UUID." })
  signerId!: string;
}

/** Cuerpo de `POST /me/signatures/:signerId/sign`. */
export class SignMySignatureRequestDto {
  @IsDefined({ message: CHALLENGE_MESSAGE })
  @IsUUID(undefined, { message: CHALLENGE_MESSAGE })
  @Doc({ description: "challenge_id devuelto por POST …/step-up." })
  challenge_id!: string;

  @IsDefined({ message: CODE_MESSAGE })
  @IsString({ message: CODE_MESSAGE })
  @Matches(STEP_UP_CODE_PATTERN, { message: CODE_MESSAGE })
  @Doc({ description: "Código de 6 dígitos (TOTP o correo). Nunca se registra." })
  code!: string;

  @IsDefined({ message: TYPED_NAME_MESSAGE })
  @Transform(trimmed)
  @IsString({ message: TYPED_NAME_MESSAGE })
  @MinLength(1, { message: TYPED_NAME_MESSAGE })
  @MaxLength(TYPED_NAME_MAX_LENGTH, { message: TYPED_NAME_MESSAGE })
  @IsCleanText(CONTROL_CHARACTER, { message: TYPED_NAME_MESSAGE })
  @Doc({
    description:
      "Nombre tecleado como firma (1–200, recortado, bien formado, sin controles). Nunca se registra.",
  })
  typed_name!: string;
}

/** Cuerpo de `POST /me/signatures/:signerId/approve`. */
export class ApproveMySignatureRequestDto {
  @IsDefined({ message: CHALLENGE_MESSAGE })
  @IsUUID(undefined, { message: CHALLENGE_MESSAGE })
  @Doc({ description: "challenge_id devuelto por POST …/step-up." })
  challenge_id!: string;

  @IsDefined({ message: CODE_MESSAGE })
  @IsString({ message: CODE_MESSAGE })
  @Matches(STEP_UP_CODE_PATTERN, { message: CODE_MESSAGE })
  @Doc({ description: "Código de 6 dígitos (TOTP o correo). Nunca se registra." })
  code!: string;
}

/** Cuerpo de `POST /me/signatures/:signerId/decline` (sin step-up). */
export class DeclineMySignatureRequestDto {
  @IsDefined({ message: REASON_MESSAGE })
  @IsIn(REASON_VALUES, { message: REASON_MESSAGE })
  @Doc({ description: `Motivo del catálogo cerrado: ${REASON_VALUES.join(" | ")}.` })
  reason_code!: SignatureDeclineReason;

  @IsOptional()
  @Transform(trimmedOrNull)
  @IsString({ message: COMMENT_MESSAGE })
  @MaxLength(DECLINE_COMMENT_MAX_LENGTH, { message: COMMENT_MESSAGE })
  @IsCleanText(CONTROL_EXCEPT_NEWLINES, { message: COMMENT_MESSAGE })
  @Doc({
    nullable: true,
    description:
      "Comentario libre opcional (≤ 500, recortado; vacío = sin comentario). Solo lo guarda documents; nunca se registra.",
  })
  comment?: string | null;
}

// ───────────────────────────── Respuestas ─────────────────────────────

/** Mi participación en una solicitud de firma (bandeja, detalle y resultado de cada acción). */
export class MySignatureDto {
  @IsUUID()
  @Doc({ description: "Id de mi participación (firmante); es el :signerId de las rutas." })
  readonly signer_id!: string;

  @IsUUID()
  readonly request_id!: string;

  @IsString()
  readonly title!: string;

  @IsString()
  @Doc({ nullable: true })
  readonly message!: string | null;

  @IsIn(ROLE_VALUES)
  @Doc({ description: `Rol: ${ROLE_VALUES.join(" | ")}.` })
  readonly role!: SignatureSignerRole;

  @IsIn(SIGNER_STATUS_VALUES)
  @Doc({ description: `Mi estado: ${SIGNER_STATUS_VALUES.join(" | ")}.` })
  readonly status!: SignatureSignerStatus;

  @IsIn(REQUEST_STATUS_VALUES)
  @Doc({
    description: `Estado efectivo de la solicitud: ${REQUEST_STATUS_VALUES.join(" | ")}.`,
  })
  readonly request_status!: SignatureRequestStatus;

  @IsIn(ROUTING_VALUES)
  @Doc({ description: `Circulación: ${ROUTING_VALUES.join(" | ")}.` })
  readonly routing!: SignatureRouting;

  @IsInt()
  @Doc({ description: "Turno (1–20); 0 en las copias (CC)." })
  readonly routing_order!: number;

  @IsString()
  @Doc({ format: "date-time" })
  readonly expires_at!: string;

  @IsString()
  @Doc({
    nullable: true,
    format: "date-time",
    description: "Primera apertura (POST …/open); null = aún sin abrir (el contenido da 409).",
  })
  readonly viewed_at!: string | null;

  @IsString()
  @Doc({ nullable: true, format: "date-time" })
  readonly acted_at!: string | null;

  @IsIn(REASON_VALUES)
  @Doc({ nullable: true, description: "Motivo si rechacé." })
  readonly decline_reason_code!: SignatureDeclineReason | null;

  @IsString()
  @Doc({ format: "date-time" })
  readonly created_at!: string;

  @IsString()
  @Doc({ nullable: true, format: "date-time" })
  readonly completed_at!: string | null;
}

/** Página de la bandeja de firma (`GET /me/signatures`). */
export class MySignaturesPageDto {
  @Doc({ nested: () => MySignatureDto, each: true })
  readonly items!: MySignatureDto[];

  @IsString()
  @Doc({ nullable: true, description: "Cursor de la página siguiente; null = última página." })
  readonly next_cursor!: string | null;
}

/** Reto de step-up abierto (`POST /me/signatures/:signerId/step-up`, 201). */
export class StepUpChallengeDto {
  @IsUUID()
  readonly challenge_id!: string;

  @IsIn(METHOD_VALUES)
  @Doc({
    description: `TOTP: el código de la app de autenticación; EMAIL_OTP: el código enviado por correo.`,
  })
  readonly method!: StepUpMethod;

  @IsString()
  @Doc({ format: "date-time" })
  readonly expires_at!: string;
}
