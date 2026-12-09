/**
 * `yarn check:openapi-dist` (R6) y `yarn openapi:dump` (R7) — documento OpenAPI de self_service (BFF
 * del portal del colaborador) construido sobre el código COMPILADO por `tsc` (Lote 6.1A, D-2; portado
 * de `payroll_service/scripts/check-openapi-dist.js`), sin allowlist, con canarios y con guarda de
 * `/run/secrets` (R8.4).
 *
 * `tsc` emite `design:type` (`emitDecoratorMetadata`) y `tsx`/esbuild no: todo lo que lea esos
 * metadatos (`class-validator-jsonschema`) puede comportarse distinto en producción. La aplicación se
 * construye con `createHttpApp` (fábrica HTTP sin efectos de arranque: sin Redis, PostgreSQL ni
 * RabbitMQ y sin leer secretos), pasando un valor EXPLÍCITO de solo documentación para el store de
 * rate limit (`IN_MEMORY_RATE_LIMIT_STORE`). La fábrica exige el contenedor poblado (R8.5): el script
 * registra los clientes SALIENTES reales (`registerIdentityClient` + `registerOutboundClients`) con
 * claves canario —son los secretos que consume la aplicación HTTP— y servicios base de solo
 * documentación (logger, reloj, generador de ids y una unidad de trabajo que falla si se usa).
 *
 * Aislamiento de secretos (R8.4), en este proceso y en el hijo `tsx`:
 *  - `fs.readFileSync`/`fs.openSync` interceptados: cualquier ruta bajo `/run/secrets` hace fallar el
 *    check (la fábrica no debe leer secretos);
 *  - TODAS las variables `*_FILE` (las de `config/env` y las que traiga el entorno) apuntan a ficheros
 *    0600 con un canario dentro de un `mkdtemp` que se borra al terminar (`runtime-secrets.ts` las lee
 *    al importarse el contenedor);
 *  - cada valor secreto (las 9 claves de `HttpSecrets` y el contenido de los `*_FILE`) es un canario
 *    único `CANARY-<uuid>` que NO puede aparecer en el documento; además se busca cualquier `CANARY-`.
 *
 * Modo verificación (sin argumentos). Falla (código 1, detalle en stderr) si:
 *  1. `openapi` ≠ `3.0.3`, o el documento de `dist` (Node puro) ≠ el de `src` (`tsx`, proceso hijo);
 *  2. las operaciones publicadas ≠ las rutas registradas (inventario `onRoute`) documentadas y no
 *     `x-internal`;
 *  3. alguna `$ref` no resuelve en `components.schemas`, un componente no está en
 *     `ALLOWED_COMPONENTS` (constante de este script) o lleva nombre de tipo nativo;
 *  4. algún canario aparece en el documento, o algo intentó leer `/run/secrets`.
 *
 * Modo volcado (`--dump [--out <fichero>]`): construye desde `dist`, aplica las comprobaciones 1–4
 * que no necesitan `src` y escribe el documento publicado en JSON canónico (claves de objeto
 * ordenadas recursivamente, arrays intactos, `JSON.stringify(doc, null, 2) + "\n"`) en `--out` o en
 * stdout. En ese modo stdout solo lleva el documento: todo lo demás va a stderr. Nunca escribe en
 * `fibex-infra` (`--out` se rechaza si su `realpath` cae dentro): la comparación la hace
 * `fibex-infra/scripts/openapi-check-all.sh`.
 */
"use strict";

const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve, sep } = require("node:path");
const { isDeepStrictEqual } = require("node:util");

const ROOT = join(__dirname, "..");
const ARGS = process.argv.slice(2);
const DUMP = ARGS.includes("--dump");
const OUT_AT = ARGS.indexOf("--out");
const OUT = OUT_AT >= 0 ? ARGS[OUT_AT + 1] : undefined;

/** Lista CERRADA de componentes publicables (D-3 reforzada): self_service lo pone todo en línea. */
const ALLOWED_COMPONENTS = [];
const NATIVE_NAMES = ["Object", "Array", "String", "Number", "Boolean", "Date"];

/** `*_FILE` de `src/shared/config/env.ts` (secretos Docker). Se redirigen todos a un `mkdtemp`. */
const SECRET_FILE_VARS = [
  "POSTGRES_APP_PASSWORD_FILE",
  "POSTGRES_MIGRATOR_PASSWORD_FILE",
  "RABBITMQ_PASSWORD_FILE",
  "INTERNAL_API_KEY_FILE",
  "PAYROLL_INTERNAL_READ_KEY_FILE",
  "ABSENCES_INTERNAL_READ_KEY_FILE",
  "TIME_INTERNAL_READ_KEY_FILE",
  "TIME_INTERNAL_WRITE_KEY_FILE",
  "DOCUMENTS_INTERNAL_KEY_SELF_SERVICE_FILE",
  "DOCUMENTS_UPLOAD_KEY_SELF_SERVICE_FILE",
  "TALENT_INTERNAL_READ_KEY_FILE",
  "TALENT_INTERNAL_WRITE_KEY_FILE",
];

const die = (message) => {
  console.error(`✗ ${message}`);
  process.exit(1);
};

if (OUT_AT >= 0 && (OUT === undefined || OUT.startsWith("--"))) {
  die("--out exige una ruta de fichero.");
}

/** `realpath` de `path` aunque el fichero aún no exista (resuelve el directorio padre). */
const realpathLoose = (path) => {
  const absolute = resolve(path);
  try {
    return fs.realpathSync(absolute);
  } catch {
    try {
      return join(fs.realpathSync(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  }
};
if (OUT !== undefined) {
  const infra = realpathLoose(join(ROOT, "..", "fibex-infra"));
  const target = realpathLoose(OUT);
  if (target === infra || target.startsWith(`${infra}${sep}`)) {
    die("openapi:dump nunca escribe en fibex-infra (lo compara openapi-check-all.sh).");
  }
}

// En modo volcado stdout es SOLO el documento: cualquier otra escritura (logs) se desvía a stderr.
const writeStdout = process.stdout.write.bind(process.stdout);
if (DUMP) {
  process.stdout.write = process.stderr.write.bind(process.stderr);
}

/**
 * Intercepta `readFileSync`/`openSync`: una ruta bajo `/run/secrets` lanza y queda anotada en
 * `globalThis.__openapiSecretReads`. Se ejecuta aquí y, como texto, al principio del hijo `tsx`.
 */
const guardSecretsDir = () => {
  const nodeFs = require("node:fs");
  const { resolve: resolvePath } = require("node:path");
  const reads = [];
  globalThis.__openapiSecretReads = reads;
  const toPath = (target) => {
    if (typeof target === "string") {
      return target;
    }
    if (Buffer.isBuffer(target)) {
      return target.toString("utf8");
    }
    if (target instanceof URL) {
      return target.protocol === "file:" ? decodeURIComponent(target.pathname) : null;
    }
    return null;
  };
  const isSecret = (target) => {
    const path = toPath(target);
    if (path === null) {
      return false;
    }
    const absolute = resolvePath(path);
    return absolute === "/run/secrets" || absolute.startsWith("/run/secrets/");
  };
  for (const name of ["readFileSync", "openSync"]) {
    const original = nodeFs[name];
    nodeFs[name] = function guarded(target, ...rest) {
      if (isSecret(target)) {
        reads.push(`${name}(${String(toPath(target))})`);
        throw new Error(`check:openapi-dist: ${name} de un secreto (${String(toPath(target))})`);
      }
      return original.call(this, target, ...rest);
    };
  }
};
guardSecretsDir();

const canary = () => `CANARY-${randomUUID()}`;

/**
 * Canarios y ficheros de secretos: se crean una vez aquí y el hijo `tsx` los hereda por el entorno
 * (`OPENAPI_CHECK_CANARIES` y los `*_FILE` ya redirigidos).
 */
const SECRETS_DIR = fs.mkdtempSync(join(tmpdir(), "self-service-openapi-secrets-"));
const cleanup = () => fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
process.on("exit", cleanup);

/** Las 9 claves de `HttpSecrets` (`config/http-secrets.ts`) que recibirían los clientes salientes. */
const HTTP_SECRET_NAMES = [
  "internalApiKey",
  "payrollReadKey",
  "absencesReadKey",
  "timeReadKey",
  "documentsReadKey",
  "timeWriteKey",
  "documentsUploadKey",
  "talentReadKey",
  "talentWriteKey",
];
const CANARIES = Object.fromEntries(HTTP_SECRET_NAMES.map((name) => [name, canary()]));
const fileVars = new Set([
  ...SECRET_FILE_VARS,
  ...Object.keys(process.env).filter((name) => name.endsWith("_FILE")),
]);
for (const name of fileVars) {
  const value = canary();
  const file = join(SECRETS_DIR, name.toLowerCase());
  fs.writeFileSync(file, value, { mode: 0o600 });
  process.env[name] = file;
  CANARIES[name] = value;
}
process.env.OPENAPI_CHECK_CANARIES = JSON.stringify(CANARIES);

/** Configuración NO secreta (como `tests/support/test-env.ts`): `config/env` valida al importarse. */
const ENV_DEFAULTS = {
  NODE_ENV: "test",
  LOG_LEVEL: "error",
  TRUSTED_PROXY_IPS: "127.0.0.1",
  POSTGRES_HOST: "localhost",
  POSTGRES_DB: "fibex_rrhh_check",
  POSTGRES_APP_USER: "app_self_service",
  RABBITMQ_HOST: "localhost",
  RABBITMQ_USER: "self_service",
  REDIS_CACHE_URL: "redis://localhost:6379",
};
for (const [key, value] of Object.entries(ENV_DEFAULTS)) {
  if (process.env[key] === undefined || process.env[key] === "") {
    process.env[key] = value;
  }
}

/**
 * Construye la app desde `httpDir` (carpeta con `app` y `openapi/openapi`) y devuelve el documento
 * publicado y las operaciones esperadas según el inventario de rutas. Se usa tal cual para `dist`
 * (este proceso) y, como texto, para `src` (proceso hijo con `tsx`).
 */
const buildDocument = async (httpDir) => {
  require("reflect-metadata");
  const { join: joinPath } = require("node:path");
  const { createHttpApp, IN_MEMORY_RATE_LIMIT_STORE, OPENAPI_DOCUMENT_ROUTE } = require(
    joinPath(httpDir, "app"),
  );
  const { routeInventory } = require(joinPath(httpDir, "openapi", "openapi"));
  const { container, registerIdentityClient, registerOutboundClients, TOKENS } = require(
    joinPath(httpDir, "..", "..", "container"),
  );
  const { rootLogger } = require(joinPath(httpDir, "..", "services", "winston-logger"));
  const { DayjsClock } = require(joinPath(httpDir, "..", "services", "dayjs-clock"));
  const { UuidV4IdGenerator } = require(
    joinPath(httpDir, "..", "services", "uuid-v4-id-generator"),
  );
  const keys = JSON.parse(process.env.OPENAPI_CHECK_CANARIES);

  // Servicios base de SOLO documentación: nada abre conexiones. La unidad de trabajo falla si se usa.
  container.registerInstance(TOKENS.Logger, rootLogger());
  container.registerInstance(TOKENS.Clock, new DayjsClock());
  container.registerInstance(TOKENS.IdGenerator, new UuidV4IdGenerator());
  container.registerInstance(TOKENS.UnitOfWork, {
    withTenant: () => {
      throw new Error("check:openapi-dist: la unidad de trabajo no se usa al documentar.");
    },
  });
  // Clientes SALIENTES reales con claves canario (los construye igual que `buildHttpServer`, sin red).
  registerIdentityClient("http://identity.invalid", keys.internalApiKey, 1000);
  registerOutboundClients(keys);

  const app = await createHttpApp({
    // Valor explícito de solo documentación: la verificación no abre Redis.
    rateLimitStore: IN_MEMORY_RATE_LIMIT_STORE,
  });
  try {
    await app.ready();
    const response = await app.inject({ method: "GET", url: OPENAPI_DOCUMENT_ROUTE });
    if (response.statusCode !== 200) {
      throw new Error(`${OPENAPI_DOCUMENT_ROUTE} respondió ${String(response.statusCode)}`);
    }
    const methodOf = (route) =>
      Array.isArray(route.method) ? route.method.join(",") : String(route.method);
    const expected = routeInventory(app)
      .filter((route) => methodOf(route) !== "HEAD")
      .filter((route) => route.schema !== undefined && typeof route.schema.operationId === "string")
      .filter((route) => route.schema["x-internal"] !== true)
      .map(
        (route) =>
          `${methodOf(route).toUpperCase()} ${String(route.url).replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`,
      )
      .sort();
    return { document: response.json(), expected };
  } finally {
    await app.close();
  }
};

const SRC_PROGRAM = `
  (${guardSecretsDir.toString()})();
  const { writeFileSync } = require("node:fs");
  (${buildDocument.toString()})(${JSON.stringify(join(ROOT, "src/shared/infrastructure/http"))})
    .then((r) => {
      if (globalThis.__openapiSecretReads.length > 0) {
        throw new Error("lectura de /run/secrets: " + globalThis.__openapiSecretReads.join(", "));
      }
      writeFileSync(process.env.OPENAPI_CHECK_OUT, JSON.stringify(r.document));
    })
    .then(() => process.exit(0))
    .catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
`;

/** Todas las `$ref` del documento, con su ruta JSON. */
const findRefs = (node, where, found) => {
  if (Array.isArray(node)) {
    node.forEach((item, index) => findRefs(item, `${where}[${String(index)}]`, found));
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref") {
        found.push({ where, ref: String(value) });
      } else {
        findRefs(value, `${where}.${key}`, found);
      }
    }
  }
  return found;
};

/** Primeras rutas JSON donde difieren dos documentos (para el mensaje de error). */
const differences = (a, b, where, out) => {
  if (out.length >= 10 || isDeepStrictEqual(a, b)) {
    return out;
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      differences(a[key], b[key], `${where}.${key}`, out);
    }
    return out;
  }
  out.push(`${where}: dist=${JSON.stringify(a)} src=${JSON.stringify(b)}`);
  return out;
};

const operationsOf = (document) =>
  Object.entries(document.paths ?? {})
    .flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`))
    .sort();

/** Claves de objeto ordenadas recursivamente; los arrays conservan su orden. */
const canonical = (node) => {
  if (Array.isArray(node)) {
    return node.map(canonical);
  }
  if (node !== null && typeof node === "object") {
    return Object.fromEntries(
      Object.keys(node)
        .sort()
        .map((key) => [key, canonical(node[key])]),
    );
  }
  return node;
};

/** Comprobaciones 1 (versión), 2, 3 y 4 sobre el documento de `dist`. */
const checkDistDocument = ({ document, expected }, failures) => {
  if (document.openapi !== "3.0.3") {
    failures.push(`openapi = ${String(document.openapi)} (se esperaba 3.0.3)`);
  }

  const published = operationsOf(document);
  if (!isDeepStrictEqual(published, expected)) {
    const missing = expected.filter((op) => !published.includes(op));
    const extra = published.filter((op) => !expected.includes(op));
    failures.push(
      `operaciones publicadas ≠ rutas registradas documentadas no x-internal. ` +
        `Faltan: [${missing.join(", ")}]. Sobran: [${extra.join(", ")}]`,
    );
  }

  const schemas = (document.components && document.components.schemas) || {};
  for (const { where, ref } of findRefs(document, "$", [])) {
    const name = ref.startsWith("#/components/schemas/")
      ? ref.slice("#/components/schemas/".length)
      : null;
    if (name === null || schemas[name] === undefined) {
      failures.push(`$ref que no resuelve en components.schemas: ${where} → ${ref}`);
    }
  }
  for (const name of Object.keys(schemas)) {
    if (!ALLOWED_COMPONENTS.includes(name) || NATIVE_NAMES.includes(name)) {
      failures.push(
        `componente no permitido: ${name} (ALLOWED_COMPONENTS = [${ALLOWED_COMPONENTS}])`,
      );
    }
  }

  const text = JSON.stringify(document);
  for (const [name, value] of Object.entries(CANARIES)) {
    if (text.includes(value)) {
      failures.push(`el secreto canario ${name} aparece en el documento publicado`);
    }
  }
  if (text.includes("CANARY-")) {
    failures.push("el documento publicado contiene un valor CANARY-");
  }
  if (globalThis.__openapiSecretReads.length > 0) {
    failures.push(`lectura de /run/secrets: ${globalThis.__openapiSecretReads.join(", ")}`);
  }
  return published.length;
};

const report = (failures, label) => {
  console.error(`✗ ${label}`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
};

const main = async () => {
  const failures = [];

  // 1) Documento desde `dist/` (tsc, con design:type).
  let dist;
  try {
    dist = await buildDocument(join(ROOT, "dist/shared/infrastructure/http"));
  } catch (error) {
    console.error("✗ La aplicación compilada (dist) no construye su documento OpenAPI:");
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  }
  const publishedCount = checkDistDocument(dist, failures);

  if (DUMP) {
    if (failures.length > 0) {
      report(failures, "openapi:dump (el documento de dist no supera las comprobaciones)");
    }
    const text = `${JSON.stringify(canonical(dist.document), null, 2)}\n`;
    if (OUT !== undefined) {
      fs.writeFileSync(OUT, text);
      console.error(`✓ openapi:dump → ${OUT} (${String(publishedCount)} operaciones publicadas)`);
      process.exit(0);
    }
    // Salir solo cuando stdout haya vaciado: con una tubería, `exit` inmediato trunca el documento.
    writeStdout(text, () => process.exit(0));
    return;
  }

  // 1b) Paridad con `src/` bajo tsx (sin design:type), con los mismos canarios y `*_FILE`.
  const workDir = fs.mkdtempSync(join(tmpdir(), "self-service-openapi-check-"));
  const outFile = join(workDir, "src-openapi.json");
  try {
    execFileSync(process.execPath, ["--import", "tsx", "-e", SRC_PROGRAM], {
      cwd: ROOT,
      env: { ...process.env, OPENAPI_CHECK_OUT: outFile },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const fromSrc = JSON.parse(fs.readFileSync(outFile, "utf8"));
    if (!isDeepStrictEqual(dist.document, fromSrc)) {
      failures.push(
        `el documento de dist (tsc) difiere del de src (tsx):\n    ${differences(dist.document, fromSrc, "$", []).join("\n    ")}`,
      );
    }
  } catch (error) {
    failures.push(`no se pudo generar el documento desde src con tsx: ${String(error.message)}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    report(failures, "check:openapi-dist");
  }
  console.log(
    `✓ check:openapi-dist: dist construye el documento (${String(publishedCount)} operaciones ` +
      `publicadas = rutas registradas documentadas no x-internal, 0 $ref, 0 componentes, ` +
      `${String(Object.keys(CANARIES).length)} canarios ausentes, 0 lecturas de /run/secrets) ` +
      `e idéntico al de src bajo tsx.`,
  );
  process.exit(0);
};

// Una promesa rechazada sin capturar puede acabar con código 0 si algún módulo instala un manejador de
// `unhandledRejection` (p. ej. el logger): todo fallo de `main` sale con 1 (hallazgo de identity, 6.1A).
main().catch((error) => {
  process.stderr.write(
    `✗ check:openapi-dist: ${error && error.stack ? error.stack : String(error)}\n`,
  );
  process.exit(1);
});
