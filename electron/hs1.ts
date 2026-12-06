// HS1 signature verification: the composite ML-DSA-65 + Ed25519 signature the
// family's release pipelines sign with (hsig), checked here and nowhere else.
//
// VERIFY ONLY. Nothing in the app signs, holds a private key or generates one;
// the release machine signs with `hsig sign` (scripts/release-manifest.ts).
//
// The format, fixed by DESIGN-pq-signatures.md section 1 and hsig's reference
// implementation (github.com/ZahakJ/hsig, commit abb6ac8), whose vector file
// tests/fixtures/hs1/hs1-vectors.json this module must agree with case by case:
//
//   M'   = Prefix || Label || byte(len(ctx)) || ctx || SHA-512(M)
//   blob = "HS" 0x01 0x01 || key_id(8) || ML-DSA-65 sig(3309) || Ed25519 sig(64)
//   key  = ML-DSA-65 public key(1952) || Ed25519 public key(32)
//
// Both halves are always checked and both must pass; no function here reports
// the verdict of one half.
//
// The Ed25519 half is STRICT, and is implemented here rather than borrowed,
// because noble's own ed25519.verify uses the cofactored equation and Node's
// depends on which TLS library Electron links:
//   · the key half is a canonical encoding of a point that is not of small
//     order (refused when the pin file is parsed, so it can never be pinned);
//   · S < L;
//   · R' = [S]B - [k]A (cofactorless) must equal the signature's R byte for
//     byte, so a non-canonical R never verifies;
//   · R must not be of small order.
//
// Libraries: @noble/post-quantum (ML-DSA-65 verify) and @noble/curves (Edwards
// point arithmetic), both pinned to exact versions with integrity hashes in
// package-lock.json. noble/post-quantum's README says it is not independently
// audited and not constant time; neither matters here: this code only verifies
// signatures over public data with public keys.
//
// Electron-free on purpose: `node --test` imports it directly.

import { createHash, timingSafeEqual } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";

const enc = new TextEncoder();

export const PREFIX = enc.encode("CompositeAlgorithmSignatures2025");
export const LABEL = enc.encode("COMPSIG-MLDSA65-Ed25519-SHA512");

export const PK_MLDSA = 1952;
export const PK_ED = 32;
export const SIG_MLDSA = 3309;
export const SIG_ED = 64;
export const PK_LEN = PK_MLDSA + PK_ED; // 1984
export const SIG_LEN = SIG_MLDSA + SIG_ED; // 3373
export const HEADER_LEN = 12;
export const BLOB_LEN = HEADER_LEN + SIG_LEN; // 3385
export const TEXT_LEN = 4514;
const PIN_KEY_CHARS = 2646;

/** `release` refuses every context whose first segment is `test`; `testing`
 *  accepts them. The app only ever verifies in release mode. */
export type Mode = "release" | "testing";

export interface Pin {
  /** Lower-case hex SHA-256 of the 1984 public-key bytes. */
  fingerprint: string;
  label: string;
  publicKey: Uint8Array;
}

export class Hs1Error extends Error {}

function sha256(b: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(b).digest());
}
function sha512(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("sha512");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}
function hex(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
}
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ── Context strings (design 1.4) ─────────────────────────────────────────────

const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^v[1-9][0-9]*$/;

/** `<app>/<artifact>[/<more>...]/v<n>`, ASCII, at most 255 bytes; in release
 *  mode the first segment must not be `test`. Checked before any key work. */
export function checkContext(ctx: Uint8Array, mode: Mode): boolean {
  if (ctx.length > 255) return false;
  for (const c of ctx) if (c > 0x7e || c < 0x20) return false;
  const s = Buffer.from(ctx).toString("latin1");
  const parts = s.split("/");
  if (parts.length < 3) return false;
  for (let i = 0; i < parts.length - 1; i += 1) if (!SEGMENT.test(parts[i])) return false;
  if (!VERSION.test(parts[parts.length - 1])) return false;
  return !(mode === "release" && parts[0] === "test");
}

// ── Strict unpadded base64url ────────────────────────────────────────────────

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_INDEX = new Map([...B64URL].map((c, i) => [c.charCodeAt(0), i]));

/** URL alphabet only, no padding, zero trailing bits; anything else throws. */
export function decodeBase64UrlStrict(s: string): Uint8Array {
  if (s.length % 4 === 1) throw new Hs1Error("not unpadded base64url");
  const out = new Uint8Array(Math.floor((s.length * 6) / 8));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < s.length; i += 1) {
    const v = B64_INDEX.get(s.charCodeAt(i));
    if (v === undefined) throw new Hs1Error("not unpadded base64url");
    acc = ((acc << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) throw new Hs1Error("non-zero trailing bits");
  return out;
}

/** The text carrier of a blob: exactly 4514 characters of unpadded base64url. */
export function decodeText(s: string): Uint8Array {
  if (s.length !== TEXT_LEN) throw new Hs1Error("text signature has the wrong length");
  const b = decodeBase64UrlStrict(s);
  if (b.length !== BLOB_LEN) throw new Hs1Error("text signature has the wrong length");
  return b;
}

// ── Ed25519, strict ──────────────────────────────────────────────────────────

const Point = ed25519.Point;
const L = Point.Fn.ORDER;

function leToBigint(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(b[i]);
  return n;
}

/** A canonically encoded curve point (y < p, no x = 0 with the sign bit set)
 *  that is not of small order, or null. */
function decodeEdKey(b: Uint8Array): InstanceType<typeof Point> | null {
  if (b.length !== PK_ED) return null;
  let p: InstanceType<typeof Point>;
  try {
    p = Point.fromBytes(b, false);
  } catch {
    return null;
  }
  // fromBytes(zip215 = false) refuses y >= p and negative zero; re-encoding is
  // a second statement of the same rule, kept because it is cheap.
  if (!bytesEqual(p.toBytes(), b)) return null;
  if (p.isSmallOrder()) return null;
  return p;
}

/** The public-key rule of HS1: right length, and an Ed25519 half that
 *  decodes under decodeEdKey. The ML-DSA half is only length-checked here; its
 *  encoding has no invalid values. */
export function publicKeyOk(pk: Uint8Array): boolean {
  return pk.length === PK_LEN && decodeEdKey(pk.subarray(PK_MLDSA)) !== null;
}

function ed25519VerifyStrict(pk: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (sig.length !== SIG_ED) return false;
  const A = decodeEdKey(pk);
  if (A === null) return false;
  const rBytes = sig.subarray(0, 32);
  const s = leToBigint(sig.subarray(32, 64));
  if (s >= L) return false;
  const k = leToBigint(sha512(rBytes, pk, msg)) % L;
  // R' = [S]B - [k]A, cofactorless. multiplyUnsafe is variable time, which is
  // fine: every input here is public.
  const rPrime = Point.BASE.multiplyUnsafe(s).subtract(A.multiplyUnsafe(k));
  if (!bytesEqual(rPrime.toBytes(), rBytes)) return false;
  // R equals R' as an encoding, so R' is R: refuse it when it is of small order.
  return !rPrime.isSmallOrder();
}

// ── The composite (design 1.1) ───────────────────────────────────────────────

function mPrime(ctx: Uint8Array, msg: Uint8Array): Uint8Array {
  return concat(PREFIX, LABEL, Uint8Array.of(ctx.length), ctx, sha512(msg));
}

/** The composite check with NO context policy (any ctx of 0..255 bytes).
 *  Exported only so the conformance tests can run hs1-vectors.json's
 *  composite cases; the app calls verifyPinned, which applies the policy. */
export function compositeVerifyForVectors(pk: Uint8Array, msg: Uint8Array, ctx: Uint8Array, sig: Uint8Array): boolean {
  if (pk.length !== PK_LEN || sig.length !== SIG_LEN || ctx.length > 255) return false;
  if (!publicKeyOk(pk)) return false;
  const m = mPrime(ctx, msg);
  let okMl = false;
  try {
    okMl = ml_dsa65.verify(sig.subarray(0, SIG_MLDSA), m, pk.subarray(0, PK_MLDSA), { context: LABEL });
  } catch {
    okMl = false;
  }
  // Both halves run, always: the answer is the AND of two full checks.
  const okEd = ed25519VerifyStrict(pk.subarray(PK_MLDSA), m, sig.subarray(SIG_MLDSA));
  return okMl && okEd;
}

// ── Pin files (design 1.5) ───────────────────────────────────────────────────

const FINGERPRINT = /^[0-9a-f]{64}$/;
const PIN_LABEL = /^[A-Za-z0-9._-]{1,64}$/;

/** Parse a pin file under the byte grammar. Anything malformed anywhere
 *  refuses the whole file: there is no partial key set. */
export function parsePins(data: Uint8Array): Pin[] {
  for (const c of data) {
    if (c !== 0x0a && (c < 0x20 || c > 0x7e)) throw new Hs1Error("pin file: byte outside LF and 0x20-0x7e");
  }
  const text = Buffer.from(data).toString("latin1");
  const pins: Pin[] = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const f = line.split(" ");
    if (f.length !== 4 || f[0] !== "hs1") throw new Hs1Error("pin file: malformed line");
    const [, fingerprint, key, label] = f;
    if (!FINGERPRINT.test(fingerprint)) throw new Hs1Error("pin file: malformed fingerprint");
    if (key.length !== PIN_KEY_CHARS) throw new Hs1Error("pin file: key has the wrong length");
    const pk = decodeBase64UrlStrict(key);
    if (pk.length !== PK_LEN) throw new Hs1Error("pin file: key has the wrong length");
    if (!publicKeyOk(pk)) throw new Hs1Error("pin file: key refused (Ed25519 half)");
    const fp = sha256(pk);
    if (!bytesEqual(enc.encode(fingerprint), enc.encode(hex(fp)))) throw new Hs1Error("pin file: fingerprint does not match the key");
    if (!PIN_LABEL.test(label)) throw new Hs1Error("pin file: malformed label");
    if (pins.some((p) => p.label === label)) throw new Hs1Error("pin file: duplicate label");
    if (pins.some((p) => bytesEqual(p.publicKey, pk))) throw new Hs1Error("pin file: duplicate key");
    pins.push({ fingerprint, label, publicKey: pk });
  }
  if (pins.length === 0) throw new Hs1Error("pin file: no keys");
  return pins;
}

// ── The one verifier the app uses ────────────────────────────────────────────

/** Verify `blob` over `msg` under one of `pins`, with the context policy of
 *  `mode` applied first. Returns the pin that verified, or null. The caller
 *  must act on the bytes it passed as `msg`, never re-read them. */
export function verifyPinned(pins: readonly Pin[], msg: Uint8Array, ctx: string | Uint8Array, blob: Uint8Array, mode: Mode): Pin | null {
  const ctxBytes = typeof ctx === "string" ? enc.encode(ctx) : ctx;
  if (!checkContext(ctxBytes, mode)) return null;
  if (blob.length !== BLOB_LEN) return null;
  if (blob[0] !== 0x48 || blob[1] !== 0x53 || blob[2] !== 0x01 || blob[3] !== 0x01) return null;
  const keyId = blob.subarray(4, HEADER_LEN);
  const sig = blob.subarray(HEADER_LEN);
  for (const pin of pins) {
    if (!bytesEqual(keyId, sha256(pin.publicKey).subarray(0, 8))) continue;
    if (compositeVerifyForVectors(pin.publicKey, msg, ctxBytes, sig)) return { ...pin, publicKey: new Uint8Array(pin.publicKey) };
  }
  return null;
}
