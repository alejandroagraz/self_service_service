/**
 * Vigilancia del CUERPO de una descarga reenviada desde documents (A7, MD-4, guardian C-1…C-5).
 *
 * `fetchStream` limpia el plazo al llegar las cabeceras; a partir de ahí, sin esta vigilancia, un
 * documents (o una red) que deja de enviar bytes deja colgados el stream del BFF y la respuesta al
 * navegador hasta el `bodyTimeout` de undici, y un navegador lento no tiene ningún techo. Traefik no lo
 * corta: solo fija `readTimeout` (lectura de la PETICIÓN), no hay `writeTimeout`.
 *
 * Dos plazos (patrón del `IdleWatchdog` de documents, copiado y no compartido: los servicios no
 * comparten código):
 *
 *   - **Inactividad** (`idleMs`): se rearma con cada trozo de documents. **La contrapresión del
 *     navegador no cuenta**: si al vencer esta etapa retiene bytes que el consumidor aún no ha recogido
 *     (lado legible lleno o con datos pendientes porque el consumidor no lee), el temporizador se rearma
 *     en vez de disparar. Con los búferes vacíos, el consumidor no frena a documents (la etapa sigue
 *     aceptando bytes), así que el silencio es de documents.
 *   - **Techo total** (`maxDurationMs`), desde el inicio del cuerpo: **sí** cuenta la contrapresión, para
 *     que un navegador que no lee no retenga el socket hacia documents indefinidamente.
 *
 * Al vencer cualquiera de los dos, la etapa se destruye con el error que aporta el llamador y
 * `pipeline()` derriba el origen; `watchDownloadBody` aborta además el `AbortController` del intento
 * (socket hacia documents cerrado, y con él el hueco de su semáforo). Con las cabeceras ya enviadas al
 * navegador, Fastify corta la conexión (descarga incompleta: `Content-Length` no cuadra).
 *
 * Los temporizadores NO se `unref()`-ean (se limpian siempre al terminar o destruirse la etapa): así
 * una fuga sería visible en los tests como un proceso que no termina.
 */
import { pipeline, type Readable, Transform, type TransformCallback } from "node:stream";

/** Motivo por el que la vigilancia corta el cuerpo. */
export type StreamTimeoutReason = "idle" | "deadline";

/** Motivo de un cuerpo que no llegó entero al consumidor (etiqueta `reason` de la métrica). */
export type DocumentStreamAbortReason = StreamTimeoutReason | "client_closed";

export const DOCUMENT_STREAM_ABORT_REASONS: readonly DocumentStreamAbortReason[] = [
  "idle",
  "deadline",
  "client_closed",
];

export interface StreamTimeoutLimits {
  /** Inactividad máxima de documents (sin contar la contrapresión del consumidor), en ms. */
  readonly idleMs: number;
  /** Duración máxima del cuerpo desde su inicio (contando la contrapresión), en ms. */
  readonly maxDurationMs: number;
}

/** Receptor de los cortes (métrica). Implementado por `DocumentStreamMetrics`. */
export interface DocumentStreamAbortObserver {
  recordAbort(reason: DocumentStreamAbortReason): void;
}

export class IdleTimeoutStream extends Transform {
  private readonly idleTimer: NodeJS.Timeout;
  private readonly deadlineTimer: NodeJS.Timeout;
  private forwarded = 0;
  private timedOutBy: StreamTimeoutReason | null = null;
  private closedByConsumer = false;
  /** Descartada a propósito por el BFF antes de servir nada (ver `discard`). */
  private discardedByServer = false;

  constructor(
    limits: StreamTimeoutLimits,
    private readonly timeoutError: (reason: StreamTimeoutReason) => Error,
  ) {
    super();
    this.idleTimer = setTimeout(() => {
      if (this.holdsUnconsumedData()) {
        // Contrapresión del consumidor, no silencio de documents: se rearma.
        this.idleTimer.refresh();
        return;
      }
      this.expire("idle");
    }, limits.idleMs);
    this.deadlineTimer = setTimeout(() => {
      this.expire("deadline");
    }, limits.maxDurationMs);
  }

  /** Bytes que documents ha entregado y esta etapa ha pasado al consumidor. */
  get bytesForwarded(): number {
    return this.forwarded;
  }

  /** Por qué no llegó entero el cuerpo al consumidor, o `null` si terminó bien o falló documents. */
  get abortReason(): DocumentStreamAbortReason | null {
    if (this.timedOutBy !== null) {
      return this.timedOutBy;
    }
    return this.closedByConsumer ? "client_closed" : null;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.forwarded += chunk.length;
    this.idleTimer.refresh();
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    // documents ya lo envió todo: no queda inactividad que vigilar. El techo sigue hasta que el
    // consumidor recoja lo retenido (con `autoDestroy`, `_destroy` lo limpia tras `end`).
    clearTimeout(this.idleTimer);
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.deadlineTimer);
    // Destruida SIN error antes de entregar el final: la cortó el consumidor (Fastify destruye el
    // payload cuando el navegador cierra). Un fallo de documents llega aquí CON error (`pipeline`).
    if (
      error === null &&
      this.timedOutBy === null &&
      !this.discardedByServer &&
      !this.readableEnded
    ) {
      this.closedByConsumer = true;
    }
    callback(error);
  }

  /**
   * Descarte DELIBERADO del BFF antes de entregar el stream a nadie (MD-5 C-8: el rastro WORM de un
   * acceso no se pudo persistir y la descarga se aborta fail-closed). No es un corte del navegador ni
   * un plazo vencido: `abortReason` queda en `null` y la métrica `…_stream_aborts_total` NO lo cuenta
   * (tampoco como `client_closed`). La destrucción sin error cierra la tubería y el `close` aborta el
   * controlador del intento (socket hacia documents liberado). Idempotente.
   */
  discard(): void {
    if (this.destroyed) {
      return;
    }
    this.discardedByServer = true;
    this.destroy();
  }

  /** Bytes retenidos en esta etapa que el consumidor aún no ha recogido. */
  private holdsUnconsumedData(): boolean {
    return this.readableLength > 0 || this.writableLength > 0;
  }

  private expire(reason: StreamTimeoutReason): void {
    if (this.destroyed) {
      return;
    }
    this.timedOutBy = reason;
    this.destroy(this.timeoutError(reason));
  }
}

export interface WatchedBodyOptions {
  readonly limits: StreamTimeoutLimits;
  /** Controlador del intento que obtuvo la respuesta: abortarlo cierra el socket hacia documents. */
  readonly controller: AbortController;
  /** Error con el que se destruye el stream al vencer un plazo (lo ve Fastify). */
  readonly timeoutError: (reason: StreamTimeoutReason) => Error;
  /** Se llama UNA vez al cerrarse la etapa sin haber entregado el cuerpo entero. */
  readonly onAbort: (reason: DocumentStreamAbortReason, bytesForwarded: number) => void;
  /** Se llama UNA vez si documents (o la red) falla a mitad del cuerpo (nunca tras un `discard`). */
  readonly onUpstreamError: (error: Error, bytesForwarded: number) => void;
}

/**
 * `pipeline(body, IdleTimeoutStream)` y cierre limpio en los dos sentidos (C-4): el `close`/`error` de
 * la etapa aborta el controlador, de modo que un corte del navegador (Fastify destruye el payload), un
 * plazo vencido o un final normal liberan siempre el socket hacia documents. Devuelve la etapa, que es
 * lo que se envía al navegador.
 */
export const watchDownloadBody = (body: Readable, options: WatchedBodyOptions): IdleTimeoutStream => {
  const watched = new IdleTimeoutStream(options.limits, options.timeoutError);
  const abortUpstream = (): void => {
    options.controller.abort();
  };
  watched.once("error", abortUpstream);
  watched.once("close", () => {
    abortUpstream();
    const reason = watched.abortReason;
    if (reason !== null) {
      options.onAbort(reason, watched.bytesForwarded);
      return;
    }
    if (watched.errored !== null) {
      options.onUpstreamError(watched.errored, watched.bytesForwarded);
    }
  });
  // El resultado de la tubería ya lo observan los oyentes de la etapa (y Fastify, vía `eos`): el
  // callback solo evita el error no manejado del origen.
  pipeline(body, watched, () => undefined);
  return watched;
};
