/**
 * Lote 5.2A-bis (DEC-68/DEC-69) — `workedSecondsOf`: segundos trabajados en la jornada vigente, pausas
 * excluidas, para el cronómetro de jornada del topbar y del portal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type {
  PunchFact,
  SessionFacts,
} from "../../src/modules/self-portal/domain/services/clock-status";
import { workedSecondsOf } from "../../src/modules/self-portal/domain/services/worked-time";

const at = (hhmmss: string): Date => new Date(`2026-11-23T${hhmmss}-04:00`);

const session = (overrides: Partial<SessionFacts> = {}): SessionFacts => ({
  status: "ACTIVE",
  onBreak: false,
  clockInAt: at("08:00:00"),
  clockOutAt: null,
  postCloseCheckoutAt: null,
  ...overrides,
});

const punch = (action: PunchFact["action"], hhmmss: string): PunchFact => ({
  action,
  punchedAt: at(hhmmss),
});

test("sin jornada, ABSENT o sin entrada → 0", () => {
  assert.equal(workedSecondsOf(null, [], at("10:00:00")), 0);
  assert.equal(
    workedSecondsOf(session({ status: "ABSENT", clockInAt: null }), [], at("10:00:00")),
    0,
  );
  assert.equal(workedSecondsOf(session({ clockInAt: null }), [], at("10:00:00")), 0);
});

test("jornada en curso sin pausas: desde la entrada hasta ahora, con segundos", () => {
  const punches = [punch("CHECK_IN", "08:00:00")];
  assert.equal(workedSecondsOf(session(), punches, at("09:30:15")), 5415);
});

test("en pausa: el tramo se cierra en el BREAK y no sigue contando", () => {
  const punches = [punch("CHECK_IN", "08:00:00"), punch("BREAK", "12:00:00")];
  const paused = session({ onBreak: true });
  assert.equal(workedSecondsOf(paused, punches, at("12:30:00")), 4 * 3600);
  assert.equal(workedSecondsOf(paused, punches, at("12:59:59")), 4 * 3600);
});

test("pausar y reanudar conserva lo trabajado y suma el tramo nuevo", () => {
  const punches = [
    punch("CHECK_IN", "08:00:00"),
    punch("BREAK", "12:00:00"),
    punch("CHECK_IN", "13:00:00"),
  ];
  assert.equal(workedSecondsOf(session(), punches, at("14:00:30")), 5 * 3600 + 30);
});

test("jornada cerrada: cuenta hasta la salida, no hasta ahora", () => {
  const punches = [
    punch("CHECK_IN", "08:00:00"),
    punch("BREAK", "12:00:00"),
    punch("CHECK_IN", "13:00:00"),
    punch("CHECK_OUT", "17:00:00"),
  ];
  const closed = session({ status: "COMPLETED", clockOutAt: at("17:00:00") });
  assert.equal(workedSecondsOf(closed, punches, at("20:00:00")), 8 * 3600);
});

test("cierre automático sin marcación de salida: corta en clockOutAt; la salida posterior no suma", () => {
  const punches = [punch("CHECK_IN", "08:00:00"), punch("CHECK_OUT", "19:00:00")];
  const auto = session({
    status: "INCOMPLETE",
    clockOutAt: at("18:00:00"),
    postCloseCheckoutAt: at("19:00:00"),
  });
  assert.equal(workedSecondsOf(auto, punches, at("20:00:00")), 10 * 3600);
});

test("marcaciones anteriores a la entrada (jornada previa) se ignoran", () => {
  const punches = [
    punch("CHECK_IN", "06:00:00"),
    punch("CHECK_OUT", "07:00:00"),
    punch("CHECK_IN", "08:00:00"),
  ];
  assert.equal(workedSecondsOf(session(), punches, at("09:00:00")), 3600);
});

test("people en pausa sin ver el BREAK: no se infla más allá de la última marcación conocida", () => {
  const punches = [punch("CHECK_IN", "08:00:00"), punch("CHECK_IN", "10:00:00")];
  assert.equal(workedSecondsOf(session({ onBreak: true }), punches, at("15:00:00")), 2 * 3600);
});

test("reloj por detrás de la entrada → 0, nunca negativo", () => {
  assert.equal(workedSecondsOf(session(), [punch("CHECK_IN", "08:00:00")], at("07:59:00")), 0);
});

test("gate B1: people en curso con el último BREAK propio sin CHECK_IN posterior → reabre en el BREAK", () => {
  const punches = [punch("CHECK_IN", "08:00:00"), punch("BREAK", "12:00:00")];
  const now = at("13:00:00");
  // Sigue avanzando con `now` (no se congela, el FE no retrocede).
  assert.equal(workedSecondsOf(session(), punches, now), 5 * 3600);
  assert.equal(workedSecondsOf(session(), punches, at("13:00:10")), 5 * 3600 + 10);
});

test("gate B2: jornada cerrada sin clockOutAt → corta en la última marcación, no en now", () => {
  const punches = [punch("CHECK_IN", "08:00:00"), punch("CHECK_OUT", "16:00:00")];
  const closed = session({ status: "COMPLETED", clockOutAt: null });
  assert.equal(workedSecondsOf(closed, punches, at("20:00:00")), 8 * 3600);
  assert.equal(workedSecondsOf(closed, punches, at("23:00:00")), 8 * 3600);
  // Sin ninguna marcación visible: 0, nunca hasta now.
  assert.equal(workedSecondsOf(closed, [], at("20:00:00")), 0);
});
