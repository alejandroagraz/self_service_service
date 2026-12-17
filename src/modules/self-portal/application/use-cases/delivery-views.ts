import type { MyDeliveryDto, MyDeliveryStateDto } from "../dtos/self-portal-deliveries.dto";
import type {
  DeliveryState,
  DocumentsPageMeta,
  EmployeeDelivery,
} from "../ports/documents-client.port";

/**
 * Vistas de los documentos recibidos por distribución (Lote 8.3B, brief común § 7): del modelo del
 * puerto (instantes como `Date`) a los DTO de respuesta (ISO 8601 UTC). Funciones puras; no añaden ni
 * quitan campos respecto del contrato § 6.7.
 */

export interface MyDeliveriesView {
  readonly items: readonly MyDeliveryDto[];
  readonly meta: DocumentsPageMeta;
}

const isoOrNull = (instant: Date | null): string | null =>
  instant === null ? null : instant.toISOString();

export const toMyDeliveryView = (delivery: EmployeeDelivery): MyDeliveryDto => ({
  id: delivery.id,
  distributionId: delivery.distributionId,
  title: delivery.title,
  message: delivery.message,
  requiresAcknowledgment: delivery.requiresAcknowledgment,
  status: delivery.status,
  deliveredAt: isoOrNull(delivery.deliveredAt),
  readAt: isoOrNull(delivery.readAt),
  acknowledgedAt: isoOrNull(delivery.acknowledgedAt),
  hasDocument: delivery.hasDocument,
  fileName: delivery.fileName,
});

export const toMyDeliveryStateView = (state: DeliveryState): MyDeliveryStateDto => ({
  id: state.id,
  status: state.status,
  readAt: state.readAt.toISOString(),
  acknowledgedAt: isoOrNull(state.acknowledgedAt),
});
