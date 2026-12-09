/**
 * Tokens de inyección de tsyringe.
 *
 * Las interfaces de TypeScript se borran en tiempo de ejecución, así que todo puerto se registra
 * contra un símbolo explícito. Centralizarlos aquí evita strings mágicos dispersos (Zero
 * Hardcoding, rulebook 4.4).
 */
export const TOKENS = {
  // Infraestructura base
  DataSource: Symbol.for("DataSource"),
  UnitOfWork: Symbol.for("IUnitOfWork"),
  IdGenerator: Symbol.for("IIdGenerator"),
  Clock: Symbol.for("IClock"),
  Logger: Symbol.for("Logger"),

  // Caché (rate limiting distribuido, ROLE=api)
  RedisClient: Symbol.for("RedisClient"),

  // Cliente HTTP de identity para validar tokens (§10.4). Solo se registra en el rol HTTP
  // (`registerIdentityClient`): el worker no valida tokens y no tiene la clave interna.
  IdentityClient: Symbol.for("IdentityClient"),

  // Clientes SALIENTES hacia los servicios hermanos (puertos del módulo self-portal). Solo el rol
  // HTTP los registra (`registerOutboundClients`), tras leer las claves per-pair; el worker no.
  PeopleClient: Symbol.for("IPeopleClient"),
  // Canal trusted-service hacia people (`/api/v1/people/internal/*`): distinto del pass-through
  // `PeopleClient`. Sirve celebraciones y estado del equipo con clave de lectura per-caller.
  PeopleInternalClient: Symbol.for("IPeopleInternalClient"),
  PayrollClient: Symbol.for("IPayrollClient"),
  AbsencesClient: Symbol.for("IAbsencesClient"),
  TimeClient: Symbol.for("ITimeClient"),
  // Jornada consolidada de people (GAP-043, Lote 4.4B1): marcación síncrona, jornada vigente y
  // respuesta al aviso de fin de turno. Clave de escritura en los POST, de lectura en el GET.
  WorkSessionClient: Symbol.for("IWorkSessionClient"),
  // Horas extra excepcionales de people (GAP-044, Lote 4.4B2): alta y lecturas del empleado, bandeja y
  // validación del supervisor directo. Misma pareja de claves que `WorkSessionClient`.
  OvertimeClient: Symbol.for("IOvertimeClient"),
  // Confianza ante documents: PDF de un recibo propio (GAP-012) y, desde el Lote 4.5A, bóveda propia,
  // política de subida, evidencias (subida/verificación con clave de escritura) y su descarga.
  DocumentsClient: Symbol.for("IDocumentsClient"),
  // Encuestas eNPS de talent (GAP-048, Lote 4.6B): `pending` con clave de lectura y `responses` con la
  // de escritura; el empleado viaja en `x-employee-id` (C-69).
  EnpsClient: Symbol.for("IEnpsClient"),
  // Contador de cortes del cuerpo de las descargas de documents (A7, MD-4). Lo comparten el
  // `DocumentsClient` (que cuenta) y `createHttpApp` (que lo expone en `/metrics`).
  DocumentStreamMetrics: Symbol.for("DocumentStreamMetrics"),
} as const;
