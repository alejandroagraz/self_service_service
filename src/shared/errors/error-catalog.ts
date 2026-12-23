/**
 * Diccionario centralizado de errores (Zero Hardcoding, rulebook 4.4 / 4.9).
 * Formato del código: SSV[MODULO][SECUENCIAL] — ej. `SSVCLK0001`. Excepciones: la sección SIG
 * (firma electrónica, Lote 8.4A), que propaga los códigos `DOCSIG…` de documents (brief común § 2.6), y
 * la sección PRC (tareas de procesos, Lote 8.5A), que propaga los códigos `PPL…` de people.
 *
 * Los mensajes van en castellano porque terminan expuestos al usuario final del frontend_rrhh;
 * los identificadores técnicos (claves, códigos) van en inglés según NAMING_CONVENTIONS.md.
 */
export interface ErrorDefinition {
  readonly code: string;
  readonly message: string;
  readonly statusCode: number;
  /**
   * `true` = el `errorHandler` NO registra el rechazo. Solo para errores cuyo emisor ya los
   * registra con un log acotado por tiempo, o para los 429.
   */
  readonly quiet?: true;
}

const define = <T extends Record<string, ErrorDefinition>>(catalog: T): T => catalog;

export const ERRORS = define({
  // ===== COM — transversales =====
  VALIDATION_FAILED: {
    code: "SSVCOM0001",
    message: "Los datos enviados no superan la validación.",
    statusCode: 422,
  },
  UNAUTHORIZED: {
    code: "SSVCOM0002",
    message: "Credenciales ausentes o inválidas.",
    statusCode: 401,
  },
  FORBIDDEN: {
    code: "SSVCOM0003",
    message: "No tiene permisos para ejecutar esta operación.",
    statusCode: 403,
  },
  INTERNAL: {
    code: "SSVCOM0004",
    message: "Error interno del servicio de autoservicio.",
    statusCode: 500,
  },
  // Los cinco siguientes no los lanza el dominio: los asigna el `errorHandler` (o el
  // `notFoundHandler`) a respuestas que produce Fastify o un limitador, para que TODA respuesta de
  // error lleve `code` (rulebook 4.8).
  ROUTE_NOT_FOUND: {
    code: "SSVCOM0006",
    message: "Ruta no encontrada.",
    statusCode: 404,
  },
  RATE_LIMIT_EXCEEDED: {
    code: "SSVCOM0007",
    message: "Demasiadas solicitudes.",
    statusCode: 429,
    quiet: true,
  },
  MALFORMED_REQUEST: {
    code: "SSVCOM0008",
    message: "La petición está mal formada (cuerpo ilegible o cabeceras inconsistentes).",
    statusCode: 400,
  },
  PAYLOAD_TOO_LARGE: {
    code: "SSVCOM0009",
    message: "El cuerpo de la petición excede el tamaño permitido.",
    statusCode: 413,
  },
  UNSUPPORTED_MEDIA_TYPE: {
    code: "SSVCOM0010",
    message: "Tipo de contenido no admitido.",
    statusCode: 415,
  },
  REQUEST_REJECTED: {
    code: "SSVCOM0011",
    message: "La petición fue rechazada.",
    statusCode: 400,
  },
  // identity no está disponible, rechazó la credencial de ESTE servicio, o agotó su cupo. El
  // usuario no ha hecho nada mal: 503, nunca 401/403 (ver §10.4).
  IDENTITY_UNAVAILABLE: {
    code: "SSVCOM0013",
    message: "El servicio de identidad no está disponible; reintente en unos segundos.",
    statusCode: 503,
    quiet: true,
  },
  // La persistencia PROPIA del BFF (PostgreSQL: transacción con su fila de Outbox) falló, p. ej. al
  // registrar el rastro WORM de un acceso (`overtime_request.evidence_accessed`, MD-5 C-8). No es un
  // hermano caído (eso es `SSVSLF0002`) ni culpa del usuario: 503 y fail-closed (no se sirve nada).
  // El emisor registra la causa; el `errorHandler` registra el rechazo.
  INTERNAL_PERSISTENCE_UNAVAILABLE: {
    code: "SSVCOM0014",
    message: "No se pudo registrar la operación; reintente en unos segundos.",
    statusCode: 503,
  },

  // ===== SLF — autoservicio del empleado (perfil, nómina, marcaciones) =====
  // El usuario autenticado no está vinculado a ningún empleado en people (404 EMPLOYEE_NOT_LINKED
  // aguas arriba): no se puede componer su vista de autoservicio.
  SELF_PROFILE_NOT_LINKED: {
    code: "SSVSLF0001",
    message: "Su usuario no está vinculado a una ficha de empleado; contacte con RRHH.",
    statusCode: 404,
  },
  // Un servicio hermano REQUERIDO (people) no pudo responder. El usuario no ha hecho nada mal: 503.
  // Las lecturas SECUNDARIAS (absences/time) degradan en su lugar y nunca llegan aquí.
  SELF_UPSTREAM_UNAVAILABLE: {
    code: "SSVSLF0002",
    message: "Un servicio necesario no está disponible; reintente en unos segundos.",
    statusCode: 503,
    quiet: true,
  },
  // GAP-012: el recibo pedido no está entre los del empleado autenticado (ajeno o inexistente:
  // anti-IDOR, no se distingue), o documents no encuentra su PDF. Nunca se filtra el detalle.
  SELF_PAYSLIP_NOT_FOUND: {
    code: "SSVSLF0003",
    message: "El recibo solicitado no existe.",
    statusCode: 404,
  },
  // GAP-012: el recibo es del empleado pero su PDF aún no está disponible (`documentId` vacío en
  // payroll, o documents lo tiene sin confirmar).
  SELF_PAYSLIP_DOCUMENT_PENDING: {
    code: "SSVSLF0004",
    message: "El PDF del recibo aún no está disponible; inténtelo más tarde.",
    statusCode: 409,
  },

  // ===== CLK — clock punches (marcaciones de reloj del empleado, por tenant) =====
  // Desde el Lote 4.4B1 (GAP-043) la autoridad de la marcación es people: el BFF traduce sus códigos.
  // Marcación inválida: nota demasiado larga, o `punchedAt` desviado más de 5 min del reloj de people
  // (`TIMCLK0011`).
  CLOCK_PUNCH_INVALID: {
    code: "SSVCLK0001",
    message: "La marcación de reloj no es válida.",
    statusCode: 422,
  },
  // people rechaza la secuencia: jornada ya abierta en la misma ventana o en su ventana de avisos
  // (`TIMCLK0005`, `errors` con `openSessionId` y `abandonAt`), jornada YA CERRADA en la ventana del
  // turno o en el día natural (`TIMCLK0005`, `errors` con `closedSessionId` y `closedSessionStatus`;
  // M9, MD-2: el portal solo dice «tu jornada ya está cerrada» si no es `ABSENT`) o salida/pausa sin
  // jornada abierta (`TIMCLK0010`, sin esos detalles). Una carrera de único en people llega sin
  // detalles. Los `errors` de people se propagan.
  CLOCK_PUNCH_INVALID_TRANSITION: {
    code: "SSVCLK0002",
    message: "La acción de marcación no es válida para su estado de jornada actual.",
    statusCode: 409,
  },
  // Entrada antes de la apertura de la ventana del turno (`TIMCLK0006`). El detalle `opensAt` lleva
  // el instante ISO de la apertura cuando people lo conoce; si no, `errors` va vacío. Si la jornada del
  // turno vigente ya está cerrada y hay una ventana posterior (M9, MD-2), además `closedSessionId` y
  // `closedSessionStatus` (tras `opensAt`).
  CLOCK_PUNCH_OUTSIDE_SHIFT_WINDOW: {
    code: "SSVCLK0003",
    message: "No se puede marcar la entrada fuera de la ventana de su turno.",
    statusCode: 409,
  },

  // ===== SHF — aviso de fin de turno (respuesta del empleado, GAP-043 §4 c) =====
  // La jornada no existe o no es del empleado autenticado (`TIMCLK0007`); no se distinguen.
  SHIFT_OVERRUN_SESSION_NOT_FOUND: {
    code: "SSVSHF0001",
    message: "La jornada indicada no existe.",
    statusCode: 404,
  },
  // No hay ningún aviso abierto: ya respondido, jornada cerrada o aviso vencido (`TIMCLK0008`).
  SHIFT_OVERRUN_NOT_OPEN: {
    code: "SSVSHF0002",
    message: "No hay ningún aviso de fin de turno pendiente de respuesta en esta jornada.",
    statusCode: 409,
  },

  // ===== OVT — horas extra excepcionales (GAP-044, Lote 4.4B2; autoridad: people) =====
  // El BFF traduce los códigos `TIMOVT*` de people (contrato 4.4B2 §5); el sufijo coincide.
  // La solicitud o la validación no superan las reglas de people (`TIMOVT0001`): justificación,
  // jornada enlazada ajena o inexistente, minutos sugeridos fuera de rango… Los `errors` se propagan.
  OVERTIME_REQUEST_INVALID: {
    code: "SSVOVT0001",
    message: "La solicitud de horas extra no es válida.",
    statusCode: 422,
  },
  // El tramo pisa horas regulares, una jornada abierta u otra solicitud no rechazada (`TIMOVT0006`).
  OVERTIME_REQUEST_OVERLAP: {
    code: "SSVOVT0006",
    message: "El tramo se solapa con su jornada regular, una jornada abierta u otra solicitud.",
    statusCode: 409,
  },
  // La empresa tiene desactivadas las solicitudes excepcionales (`TIMOVT0008`).
  OVERTIME_EXCEPTIONS_DISABLED: {
    code: "SSVOVT0008",
    message: "Las solicitudes excepcionales de horas extra no están habilitadas.",
    statusCode: 422,
  },
  // La solicitud ya no admite la operación (estado o tipo; p. ej. ya validada) (`TIMOVT0009`).
  OVERTIME_REQUEST_INVALID_TRANSITION: {
    code: "SSVOVT0009",
    message: "El estado de la solicitud de horas extra no admite esta operación.",
    statusCode: 409,
  },
  // El usuario no es el supervisor directo de la solicitud, o no es un supervisor activo
  // (`TIMOVT0010`). Una solicitud ajena o inexistente responde igual (sin oráculo, D11).
  OVERTIME_NOT_DIRECT_SUPERVISOR: {
    code: "SSVOVT0010",
    message: "No es el supervisor directo responsable de esta solicitud.",
    statusCode: 403,
  },
  // El tramo es futuro o supera 24 horas (`TIMOVT0011`).
  OVERTIME_REQUEST_INVALID_SPAN: {
    code: "SSVOVT0011",
    message: "El tramo de horas extra no puede ser futuro ni superar 24 horas.",
    statusCode: 422,
  },

  // La empresa exige evidencia para las solicitudes excepcionales y no se adjuntó ninguna (`TIMOVT0007`).
  OVERTIME_EVIDENCE_REQUIRED: {
    code: "SSVOVT0007",
    message: "Debe adjuntar al menos una evidencia para solicitar horas extra excepcionales.",
    statusCode: 422,
  },
  // Lote 4.5A: alguna evidencia adjunta no es una evidencia confirmada del propio empleado (documents
  // `verify`). `errors` lleva un `{ field: "evidenceDocumentIds", issue: "<id>" }` por id inválido.
  OVERTIME_EVIDENCE_INVALID: {
    code: "SSVOVT0013",
    message: "Alguna evidencia adjunta no existe o no le pertenece.",
    statusCode: 422,
  },
  // MD-6A I-5: la `Idempotency-Key` del alta ya se usó para otra solicitud con distinto contenido
  // (people `TIMOVT0013`). El sufijo NO coincide con el de people porque `SSVOVT0013` ya
  // es `OVERTIME_EVIDENCE_INVALID` (código propio del BFF). El portal debe renovar la clave.
  OVERTIME_IDEMPOTENCY_KEY_REUSED: {
    code: "SSVOVT0014",
    message:
      "La clave de idempotencia ya se usó para otra solicitud con distinto contenido; genere una nueva.",
    statusCode: 422,
  },

  // ===== DOC — bóveda documental propia y evidencias (Lote 4.5A; autoridad: documents) =====
  // El documento pedido no está entre los del empleado autenticado (ajeno, inexistente, de un kind no
  // visible o sin confirmar): no se distingue (anti-IDOR).
  SELF_DOCUMENT_NOT_FOUND: {
    code: "SSVDOC0001",
    message: "El documento solicitado no existe.",
    statusCode: 404,
  },
  // Lote 8.3B (brief común § 6.7): la entrega no es del empleado autenticado, no existe o no es
  // visible (PENDING, REVOKED, FAILED; 404 o 410 de documents): no se distingue (anti-IDOR).
  SELF_DELIVERY_NOT_FOUND: {
    code: "SSVDOC0002",
    message: "El documento recibido no existe.",
    statusCode: 404,
  },
  // Contenido pedido antes de abrir la entrega (`read_at` vacío, C2-10): primero `POST …/open`.
  SELF_DELIVERY_NOT_OPENED: {
    code: "SSVDOC0003",
    message: "Abra el documento recibido antes de descargarlo.",
    statusCode: 409,
  },
  // Acuse sobre una entrega que no lo exige o que aún no se abrió (409 de documents; no se distinguen).
  SELF_DELIVERY_ACK_NOT_ALLOWED: {
    code: "SSVDOC0004",
    message: "El documento recibido no admite acuse: no lo exige o aún no se ha abierto.",
    statusCode: 409,
  },
  // La evidencia supera el límite de subida del tenant (o el techo técnico de 25 MB). `errors` lleva
  // `{ field: "max_size_mb", issue: "<n>" }` tal como lo da documents.
  EVIDENCE_TOO_LARGE: {
    code: "SSVDOC0009",
    message: "El fichero supera el tamaño máximo permitido.",
    statusCode: 413,
  },
  // El contenido real del fichero (firma) no es un tipo admitido para evidencias, o no coincide con el
  // declarado. `errors` lleva los tipos admitidos tal como los da documents.
  EVIDENCE_UNSUPPORTED_TYPE: {
    code: "SSVDOC0010",
    message: "Tipo de fichero no admitido para la evidencia.",
    statusCode: 415,
  },

  // ===== SIG — firma electrónica del portal (Lote 8.4A; autoridad: documents) =====
  // EXCEPCIÓN al formato `SSV…` (brief común § 2.6): los rechazos de documents en las rutas
  // `/me/signatures…` se propagan con el MISMO código `DOCSIG…` y el mismo status, de modo que el portal
  // y la administración comparten un único catálogo de firma. Solo los previstos para cada ruta
  // (`SIGNATURE_ERRORS` de `documents-client.ts`); cualquier otro rechazo es contrato roto (503
  // `SSVSLF0002`). Ninguno lleva el título, el nombre tecleado, el comentario ni el código OTP.
  // Firmante ajeno (otro empleado u otro usuario), inexistente o de otro tenant: no se distingue.
  SIGNATURE_NOT_FOUND: {
    code: "DOCSIG0004",
    message: "La solicitud de firma no existe.",
    statusCode: 404,
  },
  SIGNATURE_REQUEST_NOT_ACTIVE: {
    code: "DOCSIG0007",
    message: "La solicitud de firma ya no está activa.",
    statusCode: 409,
  },
  // documents ya confirmó la transición a EXPIRED (caducidad perezosa) antes de responder.
  SIGNATURE_REQUEST_EXPIRED: {
    code: "DOCSIG0008",
    message: "La solicitud de firma ha caducado.",
    statusCode: 409,
  },
  SIGNATURE_NOT_YOUR_TURN: {
    code: "DOCSIG0009",
    message: "Todavía no es tu turno en esta solicitud de firma.",
    statusCode: 409,
  },
  // Tope de retos de step-up del firmante (≤ 10 por firmante).
  SIGNATURE_STEP_UP_LIMIT: {
    code: "DOCSIG0010",
    message: "Has pedido demasiados códigos de verificación para esta firma.",
    statusCode: 429,
  },
  SIGNATURE_SIGNER_LOCKED: {
    code: "DOCSIG0011",
    message: "Tu participación en esta firma está bloqueada por demasiados intentos fallidos.",
    statusCode: 423,
  },
  // `content`, `step-up`, `sign` y `approve` exigen el `open` previo (v2 § 4).
  SIGNATURE_NOT_OPENED: {
    code: "DOCSIG0012",
    message: "Abre y revisa el documento antes de continuar.",
    statusCode: 409,
  },
  SIGNATURE_DOCUMENT_INTEGRITY: {
    code: "DOCSIG0014",
    message: "El documento no supera la comprobación de integridad; no se puede firmar.",
    statusCode: 409,
  },
  SIGNATURE_STEP_UP_UNAVAILABLE: {
    code: "DOCSIG0016",
    message: "La verificación de identidad no está disponible; inténtalo de nuevo en unos minutos.",
    statusCode: 503,
  },
  // `errors` lleva `{ field: "attempts_left", issue: "<n>" }` tal como lo da documents.
  SIGNATURE_STEP_UP_INVALID: {
    code: "DOCSIG0017",
    message: "El código de verificación no es válido.",
    statusCode: 422,
  },
  // `errors` lleva `{ field: "locked_until", issue: "<instante>" }` tal como lo da documents.
  SIGNATURE_STEP_UP_LOCKED: {
    code: "DOCSIG0018",
    message: "La verificación de identidad está bloqueada temporalmente por demasiados fallos.",
    statusCode: 423,
  },

  // ===== ENP — encuestas eNPS anónimas (GAP-048, Lote 4.6B; autoridad: talent) =====
  // Anonimato (D-5, C-69): ninguno lleva `details`; nunca se cita el empleado, la puntuación ni el
  // comentario. talent respondió 409: la participación del empleado en esa campaña ya existe.
  ENPS_ALREADY_RESPONDED: {
    code: "SSVENP0001",
    message: "Ya respondiste esta encuesta.",
    statusCode: 409,
  },
  // talent respondió 404: la campaña no existe en el tenant o el empleado no está ACTIVE en su
  // read-model. No se distinguen (sin oráculo).
  ENPS_CAMPAIGN_NOT_FOUND: {
    code: "SSVENP0002",
    message: "La encuesta no existe o no está disponible para ti.",
    statusCode: 404,
  },
  // talent respondió 422: la campaña no está abierta o hoy (VET) queda fuera de su ventana.
  ENPS_CAMPAIGN_NOT_OPEN: {
    code: "SSVENP0003",
    message: "La encuesta no admite respuestas: no está abierta o está fuera de plazo.",
    statusCode: 422,
  },

  // ===== PRC — tareas de procesos del portal (Lote 8.5A; autoridad: people) =====
  // EXCEPCIÓN al formato `SSV…`, como SIG (brief común § 4.3): los rechazos 404/409/422 de people en
  // `/me/tasks…` y `/me/team-tasks` se propagan con su MISMO código `PPL…` y status. Estos son los
  // previstos por el contrato (8.5A: `PPLPRC0002`/`0008`; 8.5B: `PPLPRC0012`/`0013` y `PPLCFD0007`,
  // este último de custom-fields); cualquier otro código de dominio de people con esos status
  // también se propaga tal cual con un mensaje genérico del BFF (`people-internal-client.ts`). Nunca
  // llevan el título, la descripción, la nota ni el valor del campo de la tarea.
  // La tarea no existe, no está liberada o el empleado no resuelve ningún hueco abierto (o su ficha no
  // tiene usuario): no se distingue (anti-IDOR).
  PROCESS_TASK_NOT_FOUND: {
    code: "PPLPRC0002",
    message: "La tarea no existe o no está asignada a usted.",
    statusCode: 404,
  },
  // La tarea ya no admite completarse (ya completada, cancelada o con un hueco sin resolver que bloquea
  // el cierre).
  PROCESS_TASK_INVALID_TRANSITION: {
    code: "PPLPRC0008",
    message: "La tarea ya no admite esta acción en su estado actual.",
    statusCode: 409,
  },
  // Lote 8.5B (`PUT /me/tasks/:taskId/custom-field`). El campo de la tarea ya no es apto para el
  // portal (archivado, o reclasificado a otra visibilidad o a una sensibilidad PII/SENSITIVE). Sin
  // eco de la clave ni de la etiqueta.
  PROCESS_TASK_FIELD_NOT_ELIGIBLE: {
    code: "PPLPRC0012",
    message: "El campo de esta tarea ya no puede rellenarse desde el portal.",
    statusCode: 409,
  },
  // `value` nulo en people (defensa en profundidad: el BFF ya lo rechaza con 422 `SSVCOM0001`).
  PROCESS_TASK_FIELD_VALUE_REQUIRED: {
    code: "PPLPRC0013",
    message: "Debe indicar un valor para el campo.",
    statusCode: 422,
  },
  // El valor no casa con el tipo, las opciones o el `required` de la definición. Sin eco del valor.
  PROCESS_TASK_FIELD_VALUE_INVALID: {
    code: "PPLCFD0007",
    message: "El valor no es válido para el campo de la tarea.",
    statusCode: 422,
  },

  // ===== CGR — celebration greetings (felicitaciones sociales del portal, por tenant) =====
  CELEBRATION_GREETING_INVALID: {
    code: "SSVCGR0001",
    message: "La felicitación no es válida.",
    statusCode: 422,
  },
});

export type ErrorKey = keyof typeof ERRORS;
