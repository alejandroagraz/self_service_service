/**
 * DTO de los documentos recibidos por distribución en el portal (Lote 8.3B, brief común § 7 y § 6.7).
 *
 * Las clases de PETICIÓN se validan con `validateDto` (`whitelist` + `forbidNonWhitelisted`): un
 * `employeeId` o cualquier parámetro no declarado → 422 `SSVCOM0001` y ningún hermano se llama. El
 * empleado sale SIEMPRE del perfil de people del principal verificado (C10).
 *
 * Las de RESPUESTA existen solo para generar el OpenAPI (DEC-16 = A); nunca se instancian.
 */
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches } from "class-validator";

import { Doc } from "../../../../shared/application/dto-docs";
import {
  OPENED_DELIVERY_STATUSES,
  VISIBLE_DELIVERY_STATUSES,
  type OpenedDeliveryStatus,
  type VisibleDeliveryStatus,
} from "../ports/documents-client.port";

/** `page` ≥ 1 (convención de paginación C2). */
const PAGE_PATTERN = /^[1-9]\d{0,8}$/;

const VISIBLE_STATUS_VALUES = VISIBLE_DELIVERY_STATUSES as unknown as string[];
const OPENED_STATUS_VALUES = OPENED_DELIVERY_STATUSES as unknown as string[];

// ───────────────────────────── Peticiones ─────────────────────────────

/** Query de `GET /me/deliveries`. Cualquier otro parámetro (p. ej. `employeeId`) → 422. */
export class MyDeliveriesQueryDto {
  @IsOptional()
  @Matches(PAGE_PATTERN, { message: "page debe ser un entero ≥ 1." })
  @Doc({ description: "Página (entero ≥ 1, defecto 1). El tamaño de página lo fija documents." })
  page?: string;
}

/** Parámetros de `/me/deliveries/:deliveryId/*` (422 si no es un UUID). */
export class MyDeliveryParamsDto {
  @IsUUID()
  deliveryId!: string;
}

// ───────────────────────────── Respuestas ─────────────────────────────

/** Un documento recibido (`GET /me/deliveries`). */
export class MyDeliveryDto {
  @IsUUID()
  readonly id!: string;

  @IsUUID()
  readonly distributionId!: string;

  @IsString()
  readonly title!: string;

  @IsString()
  @Doc({ nullable: true })
  readonly message!: string | null;

  @IsBoolean()
  @Doc({ description: "Si exige «He leído y acepto» (acuse; NO es una firma electrónica)." })
  readonly requiresAcknowledgment!: boolean;

  @IsIn(VISIBLE_STATUS_VALUES)
  @Doc({ description: `Estado: ${VISIBLE_STATUS_VALUES.join(" | ")}.` })
  readonly status!: VisibleDeliveryStatus;

  @IsString()
  @Doc({ nullable: true, format: "date-time" })
  readonly deliveredAt!: string | null;

  @IsString()
  @Doc({
    nullable: true,
    format: "date-time",
    description: "Instante de la primera apertura; null = aún sin abrir (el contenido da 409).",
  })
  readonly readAt!: string | null;

  @IsString()
  @Doc({ nullable: true, format: "date-time" })
  readonly acknowledgedAt!: string | null;

  @IsBoolean()
  @Doc({ description: "true si hay un fichero que descargar tras abrir." })
  readonly hasDocument!: boolean;

  @IsString()
  @Doc({ nullable: true, description: "Nombre del fichero, si documents lo da." })
  readonly fileName!: string | null;
}

/** Estado tras `POST /me/deliveries/:deliveryId/open` o `/acknowledge`. */
export class MyDeliveryStateDto {
  @IsUUID()
  readonly id!: string;

  @IsIn(OPENED_STATUS_VALUES)
  @Doc({ description: `Estado: ${OPENED_STATUS_VALUES.join(" | ")}.` })
  readonly status!: OpenedDeliveryStatus;

  @IsString()
  @Doc({ format: "date-time" })
  readonly readAt!: string;

  @IsString()
  @Doc({ nullable: true, format: "date-time" })
  readonly acknowledgedAt!: string | null;
}
