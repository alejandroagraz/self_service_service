import type { PunchFact, SessionFacts } from "./clock-status";

const MS_PER_SECOND = 1_000;

/**
 * Lote 5.2A-bis (DEC-68/DEC-69): segundos trabajados en la jornada VIGENTE de people, pausas
 * excluidas, hasta `now` (o hasta la salida, si la jornada ya está cerrada). Alimenta el cronómetro de
 * jornada del topbar y del portal. Dominio puro.
 *
 * - Sin jornada, jornada `ABSENT` o sin `clockInAt` → 0.
 * - La jornada abre en `clockInAt` (la entrada que aceptó people). Sobre ella, las marcaciones propias
 *   del BFF en `[clockInAt, fin]` (ASC): `BREAK`/`CHECK_OUT` cierran el tramo abierto y `CHECK_IN`
 *   reanuda uno nuevo (el `CHECK_IN` de la entrada coincide con `clockInAt` y no abre nada extra).
 * - Fin del cómputo: la salida de people (`clockOutAt`) si la jornada está cerrada, aunque se cerrara
 *   automáticamente sin marcación de salida; si no, `now`. La salida posterior a un cierre automático
 *   (`postCloseCheckoutAt`) no suma tiempo: la jornada ya estaba cerrada.
 * - Si people dice que la jornada está en pausa (`onBreak`) pero no se ve la marcación `BREAK` que la
 *   abrió, el tramo abierto no se cuenta más allá de la última marcación conocida (nunca se infla).
 * - Si people dice que la jornada sigue en curso (`ACTIVE` sin `onBreak`) pero la última marcación
 *   propia la cerró (`BREAK` sin `CHECK_IN` posterior: la reanudación se aceptó en people y no llegó a
 *   `clock_punches`, o entró por otro canal), el tramo se reabre en esa última marcación: el instante
 *   real de la reanudación no se conoce y congelar el valor haría retroceder el cronómetro del FE en
 *   cada refresco. Puede contar como trabajada esa pausa (limitación documentada, gate 5.2A-bis B1).
 * - Jornada cerrada sin `clockOutAt` (el tipo lo admite): se corta en la última marcación conocida, nunca
 *   en `now` (una jornada cerrada no sigue sumando).
 * - Limitación (gate 5.2A-bis B3): solo se ven las marcaciones del BFF; lo fichado por otro canal o
 *   corregido por RRHH en people no entra en el cómputo.
 * - Entero (segundos, redondeo hacia abajo) y >= 0.
 */
export const workedSecondsOf = (
  session: SessionFacts | null,
  punches: readonly PunchFact[],
  now: Date,
): number => {
  if (session === null || session.status === "ABSENT" || session.clockInAt === null) return 0;
  const startMs = session.clockInAt.getTime();
  const closed = session.status === "COMPLETED" || session.status === "INCOMPLETE";
  const endMs = closed
    ? (session.clockOutAt ?? latestPunchAt(punches, startMs, now.getTime())).getTime()
    : now.getTime();
  if (endMs <= startMs) return 0;

  let totalMs = 0;
  let openAt: number | null = startMs;
  let lastKnownMs = startMs;
  for (const punch of punches) {
    const punchMs = punch.punchedAt.getTime();
    if (punchMs < startMs || punchMs > endMs) continue;
    lastKnownMs = Math.max(lastKnownMs, punchMs);
    if (punch.action === "CHECK_IN") {
      openAt ??= punchMs;
    } else if (openAt !== null) {
      totalMs += punchMs - openAt;
      openAt = null;
    }
  }
  // B1: people dice «en curso» y la última marcación propia cerró el tramo → reabrir en ella.
  if (openAt === null && !closed && !session.onBreak) openAt = lastKnownMs;
  if (openAt !== null) {
    const closeAt = !closed && session.onBreak ? lastKnownMs : endMs;
    totalMs += Math.max(0, closeAt - openAt);
  }
  return Math.max(0, Math.floor(totalMs / MS_PER_SECOND));
};

/** Última marcación en `[startMs, nowMs]`, o `startMs` si no hay ninguna (cierre sin `clockOutAt`). */
const latestPunchAt = (punches: readonly PunchFact[], startMs: number, nowMs: number): Date => {
  let latest = startMs;
  for (const punch of punches) {
    const punchMs = punch.punchedAt.getTime();
    if (punchMs >= startMs && punchMs <= nowMs) latest = Math.max(latest, punchMs);
  }
  return new Date(latest);
};
