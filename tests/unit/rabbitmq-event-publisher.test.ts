/**
 * M1 (MD-5): sobre que publica `RabbitMqEventPublisher` con un `ConfirmChannel` falso que captura el
 * `Buffer`. Se comprueba que `aggregate_type` y `aggregate_id` van AL FINAL, que el resto del sobre no
 * cambia (claves, orden y valores), que `sequence` es numérico y que las opciones AMQP no cambian.
 */
import "../support/test-env";

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import type { ConfirmChannel, Options } from "amqplib";

import {
  RabbitMqEventPublisher,
  type OutboundEvent,
} from "../../src/shared/infrastructure/messaging/rabbitmq-event-publisher";

interface Captured {
  readonly exchange: string;
  readonly routingKey: string;
  readonly body: Buffer;
  readonly options: Options.Publish | undefined;
}

const fakeChannel = (captured: Captured[], ackError: Error | null = null): ConfirmChannel =>
  ({
    publish: (
      exchange: string,
      routingKey: string,
      body: Buffer,
      options: Options.Publish | undefined,
      callback: (error: Error | null) => void,
    ): boolean => {
      captured.push({ exchange, routingKey, body, options });
      callback(ackError);
      return true;
    },
  }) as unknown as ConfirmChannel;

const event = (overrides: Partial<OutboundEvent> = {}): OutboundEvent => ({
  eventId: randomUUID(),
  tenantId: randomUUID(),
  type: "attendance.punched",
  occurredAt: "2026-12-02T10:00:00.000Z",
  sequence: "42",
  payload: { clockPunchId: randomUUID(), action: "CHECK_IN" },
  aggregateType: "clock_punch",
  aggregateId: randomUUID(),
  ...overrides,
});

test("M1: aggregate_type y aggregate_id al final del sobre; el resto idéntico y en el mismo orden", async () => {
  const captured: Captured[] = [];
  const publisher = new RabbitMqEventPublisher(fakeChannel(captured), "self_service.events");
  const outbound = event();

  await publisher.publish(outbound);

  assert.equal(captured.length, 1);
  const body = JSON.parse(captured[0].body.toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), [
    "event_id",
    "tenant_id",
    "type",
    "occurred_at",
    "sequence",
    "payload",
    "aggregate_type",
    "aggregate_id",
  ]);
  assert.deepEqual(body, {
    event_id: outbound.eventId,
    tenant_id: outbound.tenantId,
    type: outbound.type,
    occurred_at: outbound.occurredAt,
    sequence: 42,
    payload: outbound.payload,
    aggregate_type: "clock_punch",
    aggregate_id: outbound.aggregateId,
  });
  assert.equal(typeof body.sequence, "number");
});

test("M1: routing key, exchange y opciones AMQP sin cambios", async () => {
  const captured: Captured[] = [];
  const publisher = new RabbitMqEventPublisher(fakeChannel(captured), "self_service.events");
  const outbound = event({
    type: "overtime_request.evidence_accessed",
    aggregateType: "overtime_request",
  });

  await publisher.publish(outbound);

  const [message] = captured;
  assert.equal(message.exchange, "self_service.events");
  assert.equal(message.routingKey, "overtime_request.evidence_accessed");
  assert.deepEqual(message.options, {
    contentType: "application/json",
    persistent: true,
    messageId: outbound.eventId,
    timestamp: Math.floor(Date.parse(outbound.occurredAt) / 1000),
    headers: { "x-tenant-id": outbound.tenantId },
  });
});

test("sequence: numérico JSON (no string) y sequence inválido o fuera de rango rechazado sin publicar", async () => {
  const captured: Captured[] = [];
  const publisher = new RabbitMqEventPublisher(fakeChannel(captured), "self_service.events");

  await publisher.publish(event({ sequence: "10" }));
  assert.equal(JSON.parse(captured[0].body.toString("utf8")).sequence, 10);

  for (const sequence of ["", " 1 ", "-1", "9007199254740992"]) {
    await assert.rejects(publisher.publish(event({ sequence })), Error, sequence);
  }
  assert.equal(captured.length, 1);
});

test("el nack del broker rechaza la publicación", async () => {
  const captured: Captured[] = [];
  const publisher = new RabbitMqEventPublisher(
    fakeChannel(captured, new Error("nack")),
    "self_service.events",
  );
  await assert.rejects(publisher.publish(event()), /nack/);
});
