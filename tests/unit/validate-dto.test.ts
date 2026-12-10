/**
 * Lote 7.2A-1 (BJ-100): `validateDto` rechaza con 422 un payload ausente o que no es un objeto, en
 * lugar de dejar escapar un `TypeError` de class-validator (500).
 */
import "reflect-metadata";

import { test } from "node:test";
import assert from "node:assert/strict";

import { IsString } from "class-validator";

import { isAppError } from "../../src/shared/errors/app-error";
import { validateDto } from "../../src/shared/infrastructure/http/validate-dto";

class NameDto {
  name!: string;
}
IsString()(NameDto.prototype, "name");

const assertValidation422 = (payload: unknown, field: string): void => {
  assert.throws(
    () => validateDto(NameDto, payload),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.statusCode, 422);
      assert.equal(error.code, "SSVCOM0001");
      assert.ok(error.details.some((detail) => detail.field === field));
      return true;
    },
  );
};

test("BJ-100: payload undefined o null → 422 (field payload), nunca TypeError", () => {
  assertValidation422(undefined, "payload");
  assertValidation422(null, "payload");
});

test("BJ-100: payload primitivo → 422 (field payload)", () => {
  assertValidation422("texto", "payload");
  assertValidation422(42, "payload");
});

test("BJ-100: un objeto válido sigue pasando y uno inválido da 422 por campo", () => {
  assert.equal(validateDto(NameDto, { name: "Ana" }).name, "Ana");
  assertValidation422({ name: 7 }, "name");
});
