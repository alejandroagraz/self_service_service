/**
 * Política de nombres de fichero seguros (Lote 7.1, BJ-079; guardian C-15, C-23). COPIA LOCAL de la
 * política de documents (`documents_service`, `domain/policies/filename-safety.policy.ts`), sin
 * dependencia entre servicios: el BFF rechaza ANTES de llamar a documents lo mismo que documents.
 *
 * Rechaza los controles (`\p{Cc}`: C0, DEL y C1), los de formato (`\p{Cf}`: bidi U+061C, U+200E/F,
 * U+202A–E y U+2066–9; invisibles U+200B, U+2060–4, U+206A–F, U+FEFF, U+FFF9–B; etiquetas
 * U+E0020–E007F) y los separadores de línea y párrafo U+2028/U+2029. Se admiten U+200C (ZWNJ) y U+200D
 * (ZWJ): forman parte de escrituras legítimas (persa, índicas) y de los emoji compuestos.
 *
 * Consecuencias aceptadas (C-23): también se rechazan U+00AD (guion débil), U+0600–0605, U+06DD y
 * U+08E2 (signos de formato árabes) y las etiquetas U+E0020–E007F; no aparecen en nombres legítimos de
 * documentos de RRHH.
 *
 * C-14: el conjunto se escribe SOLO con escapes (`\u…`, `\p{…}`), nunca con caracteres literales.
 */
export const UNSAFE_FILENAME_CHARS = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** `true` si el nombre no contiene ningún carácter de `UNSAFE_FILENAME_CHARS`. */
export const isSafeFilename = (name: string): boolean => !UNSAFE_FILENAME_CHARS.test(name);
