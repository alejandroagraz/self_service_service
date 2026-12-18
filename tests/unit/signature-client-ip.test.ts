/**
 * Lote 8.4A (C-8, guardian B-8): `x-client-ip` solo con una IPv4/IPv6 válida y SIN zona IPv6 (`%`),
 * aunque `net.isIP` acepte `fe80::1%eth0`.
 */
import "../support/test-env";
import "reflect-metadata";

import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";

import { clientIpOf } from "../../src/modules/self-portal/infrastructure/http/controllers/signatures-portal.controller";

test("B-8: una IPv6 con zona (%) no viaja aunque net.isIP la acepte", () => {
  assert.equal(isIP("fe80::1%eth0"), 6, "premisa: net.isIP acepta la zona");
  for (const ip of ["fe80::1%eth0", "fe80::1%25eth0", "::1%lo", "%"]) {
    assert.equal(clientIpOf({ ip }), null, ip);
  }
});

test("C-8: IPv4 e IPv6 válidas viajan; lo no reconocible, no", () => {
  assert.equal(clientIpOf({ ip: "203.0.113.7" }), "203.0.113.7");
  assert.equal(clientIpOf({ ip: "2001:db8::1" }), "2001:db8::1");
  for (const ip of ["", "no-es-una-ip", "203.0.113.7:80"]) {
    assert.equal(clientIpOf({ ip }), null, ip);
  }
});
