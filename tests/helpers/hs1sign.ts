// TESTS ONLY: an HS1 signer, so the update tests can build forged and genuine
// releases. The app has no signer (electron/hs1.ts verifies only); releases
// are signed by hsig. Keys here come from hsig's PUBLIC test seeds, or are
// made fresh per test run and never written outside a temp directory.

import { createHash, randomBytes } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { LABEL, PREFIX } from "../../electron/hs1.ts";

export interface TestKey {
  seed: Uint8Array; // 64 bytes: ML-DSA seed || Ed25519 seed (hsig's key file)
  publicKey: Uint8Array;
  fingerprint: string;
}

export function keyFromSeed(seed: Uint8Array): TestKey {
  const ml = ml_dsa65.keygen(seed.subarray(0, 32)).publicKey;
  const ed = ed25519.getPublicKey(seed.subarray(32, 64));
  const publicKey = new Uint8Array(Buffer.concat([ml, ed]));
  return { seed, publicKey, fingerprint: createHash("sha256").update(publicKey).digest("hex") };
}

export function freshKey(): TestKey {
  return keyFromSeed(new Uint8Array(randomBytes(64)));
}

export function pinLine(k: TestKey, label: string): string {
  return `hs1 ${k.fingerprint} ${Buffer.from(k.publicKey).toString("base64url")} ${label}`;
}

/** An HS1 blob over `msg` in `ctx` (no context policy: tests sign test and
 *  wrong contexts on purpose). */
export function sign(k: TestKey, msg: Uint8Array, ctx: string): Uint8Array {
  const c = new TextEncoder().encode(ctx);
  const digest = createHash("sha512").update(msg).digest();
  const m = Buffer.concat([PREFIX, LABEL, Uint8Array.of(c.length), c, digest]);
  const sk = ml_dsa65.keygen(k.seed.subarray(0, 32)).secretKey;
  const mlSig = ml_dsa65.sign(m, sk, { context: LABEL });
  const edSig = ed25519.sign(m, k.seed.subarray(32, 64));
  const keyId = createHash("sha256").update(k.publicKey).digest().subarray(0, 8);
  return new Uint8Array(Buffer.concat([Buffer.from([0x48, 0x53, 0x01, 0x01]), keyId, mlSig, edSig]));
}
