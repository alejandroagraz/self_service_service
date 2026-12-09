/**
 * Tipos de `class-transformer/cjs/storage`, el almacén de metadatos de `@Type(...)`.
 *
 * El paquete publica el JavaScript en `cjs/` y los tipos en `types/`, sin `exports` que los una, así
 * que TypeScript no encuentra declaración para la ruta de ejecución. `route-schema.ts` necesita esa
 * instancia (la misma que rellena `@Type`) para que `class-validator-jsonschema` resuelva los DTO
 * anidados sin depender de `emitDecoratorMetadata`, que `tsx` (dev y tests) no emite.
 */
declare module "class-transformer/cjs/storage" {
  import type { MetadataStorage } from "class-transformer/types/MetadataStorage";

  export const defaultMetadataStorage: MetadataStorage;
}
