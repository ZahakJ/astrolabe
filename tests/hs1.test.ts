// HS1 conformance: electron/hs1.ts against hsig's own vector file.
//
// tests/fixtures/hs1/hs1-vectors.json is a byte-for-byte copy of
// testdata/pq/hs1-vectors.json of the hsig reference implementation at commit abb6ac8,
// generated there from fixed public seeds. Its SHA-256 is pinned below and in
// tests/fixtures/hs1/SHA256SUMS; a copy that drifts fails before any case runs.
// Every case must get the verdict the Go reference (and hsig's independent
// Python verifier) gives it: pin files, raw composite, pinned blobs, context
// strings and text carriers.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  BLOB_LEN,
  checkContext,
  compositeVerifyForVectors,
  decodeText,
  LABEL,
  parsePins,
  PREFIX,
  verifyPinned,
  type Mode,
} from "../electron/hs1.ts";

const VECTORS_SHA256 = "2febe1b3ff15621da107d53e4f95fb973693fd0ce5d65532cc824cdbd48191ea";
const raw = readFileSync(new URL("./fixtures/hs1/hs1-vectors.json", import.meta.url));
const h = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));
const enc = new TextEncoder();

interface Vectors {
  format: string;
  prefix_hex: string;
  label: string;
  keys: { name: string; seed_hex: string; public_key_hex: string; fingerprint: string; key_id_hex: string; pinned: boolean; pin_line: string }[];
  pins: string;
  pin_file_cases: { id: string; text: string; valid: boolean }[];
  composite_cases: { id: string; public_key_hex: string; msg_hex: string; ctx_hex: string; sig_hex: string; valid: boolean }[];
  blob_cases: { id: string; msg_hex: string; ctx_hex: string; blob_hex: string; mode: Mode; valid: boolean }[];
  context_cases: { id: string; ctx_hex: string; release: boolean; testing: boolean }[];
  text_cases: { id: string; text: string; valid: boolean; blob_hex: string }[];
}

describe("hs1-vectors.json", () => {
  it("is the pinned copy of hsig abb6ac8's file", () => {
    assert.equal(createHash("sha256").update(raw).digest("hex"), VECTORS_SHA256);
    const sums = readFileSync(new URL("./fixtures/hs1/SHA256SUMS", import.meta.url), "utf8");
    assert.match(sums, new RegExp(`^${VECTORS_SHA256}  hs1-vectors\\.json$`, "m"));
  });

  const v = JSON.parse(raw.toString("utf8")) as Vectors;

  it("names the same constants", () => {
    assert.equal(v.format, "HS1");
    assert.equal(Buffer.from(PREFIX).toString("hex"), v.prefix_hex);
    assert.equal(new TextDecoder().decode(LABEL), v.label);
  });

  it("keys: the seeds give the stated public keys (noble keygen agrees with Go)", () => {
    for (const k of v.keys) {
      const seed = h(k.seed_hex);
      const ml = ml_dsa65.keygen(seed.subarray(0, 32)).publicKey;
      const ed = ed25519.getPublicKey(seed.subarray(32));
      const pk = Buffer.concat([ml, ed]);
      assert.equal(pk.toString("hex"), k.public_key_hex, k.name);
      assert.equal(createHash("sha256").update(pk).digest("hex"), k.fingerprint, k.name);
      assert.equal(createHash("sha256").update(pk).digest().subarray(0, 8).toString("hex"), k.key_id_hex, k.name);
    }
  });

  it(`pin_file_cases: all ${v.pin_file_cases.length} get the reference verdict`, () => {
    const wrong: string[] = [];
    for (const c of v.pin_file_cases) {
      let got: boolean;
      try {
        parsePins(enc.encode(c.text));
        got = true;
      } catch {
        got = false;
      }
      if (got !== c.valid) wrong.push(`${c.id}: got ${got}`);
    }
    assert.deepEqual(wrong, []);
  });

  it(`composite_cases: all ${v.composite_cases.length} get the reference verdict`, () => {
    const wrong: string[] = [];
    for (const c of v.composite_cases) {
      const got = compositeVerifyForVectors(h(c.public_key_hex), h(c.msg_hex), h(c.ctx_hex), h(c.sig_hex));
      if (got !== c.valid) wrong.push(`${c.id}: got ${got}`);
    }
    assert.deepEqual(wrong, []);
  });

  it(`blob_cases: all ${v.blob_cases.length} get the reference verdict under the vector pins`, () => {
    const pins = parsePins(enc.encode(v.pins));
    const wrong: string[] = [];
    for (const c of v.blob_cases) {
      const got = verifyPinned(pins, h(c.msg_hex), h(c.ctx_hex), h(c.blob_hex), c.mode) !== null;
      if (got !== c.valid) wrong.push(`${c.id}: got ${got}`);
    }
    assert.deepEqual(wrong, []);
  });

  it(`context_cases: all ${v.context_cases.length} get the reference verdict in both modes`, () => {
    const wrong: string[] = [];
    for (const c of v.context_cases) {
      const ctx = h(c.ctx_hex);
      if (checkContext(ctx, "release") !== c.release) wrong.push(`${c.id} release`);
      if (checkContext(ctx, "testing") !== c.testing) wrong.push(`${c.id} testing`);
    }
    assert.deepEqual(wrong, []);
  });

  it(`text_cases: all ${v.text_cases.length} get the reference verdict and bytes`, () => {
    const wrong: string[] = [];
    for (const c of v.text_cases) {
      let got: Uint8Array | null;
      try {
        got = decodeText(c.text);
      } catch {
        got = null;
      }
      if ((got !== null) !== c.valid) wrong.push(`${c.id}: got ${got !== null}`);
      else if (got !== null && (got.length !== BLOB_LEN || Buffer.from(got).toString("hex") !== c.blob_hex)) wrong.push(`${c.id}: bytes`);
    }
    assert.deepEqual(wrong, []);
  });

  it("covers every case kind the reference has (no section silently skipped)", () => {
    const n = v.pin_file_cases.length + v.composite_cases.length + v.blob_cases.length + v.context_cases.length + v.text_cases.length;
    assert.equal(n, 139);
  });
});

describe("HS1 rules the vectors only imply", () => {
  const v = JSON.parse(raw.toString("utf8")) as Vectors;
  const pins = parsePins(enc.encode(v.pins));
  const good = v.blob_cases.find((c) => c.id === "valid-astrolabe-release-manifest-v1-spare");
  assert.ok(good);

  it("a valid astrolabe signature verifies under the pinned spare and returns a copy of the pin", () => {
    const pin = verifyPinned(pins, h(good.msg_hex), "astrolabe/release-manifest/v1", h(good.blob_hex), "release");
    assert.ok(pin);
    assert.equal(pin.label, "spare");
    pin.publicKey.fill(0);
    assert.ok(verifyPinned(pins, h(good.msg_hex), "astrolabe/release-manifest/v1", h(good.blob_hex), "release"));
  });

  it("every single-bit flip anywhere in the blob is refused", () => {
    const blob = h(good.blob_hex);
    const msg = h(good.msg_hex);
    // Every byte of the header, and a stride across both signature halves.
    const offsets = [...Array(12).keys(), ...Array.from({ length: 200 }, (_, i) => 12 + Math.floor((i * (BLOB_LEN - 13)) / 199))];
    for (const off of offsets) {
      const b = new Uint8Array(blob);
      b[off] ^= 1 << off % 8;
      assert.equal(verifyPinned(pins, msg, "astrolabe/release-manifest/v1", b, "release"), null, `offset ${off}`);
    }
  });

  it("an identity Ed25519 key (R = rB, S = r verifies for any message under plain Ed25519) cannot be pinned", () => {
    // G2 review, notes for the ports, item 2: the vector hsig promised to add.
    const ml = h(v.keys[0].public_key_hex).subarray(0, 1952);
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const pk = Buffer.concat([ml, identity]);
    const fp = createHash("sha256").update(pk).digest("hex");
    const line = `hs1 ${fp} ${pk.toString("base64url")} evil`;
    assert.throws(() => parsePins(enc.encode(line)));
    const r = 12345n;
    const R = ed25519.Point.BASE.multiply(r).toBytes();
    const S = new Uint8Array(32);
    let x = r;
    for (let i = 0; i < 32; i += 1, x >>= 8n) S[i] = Number(x & 0xffn);
    const sig = Buffer.concat([new Uint8Array(3309), R, S]);
    assert.equal(compositeVerifyForVectors(pk, enc.encode("anything"), enc.encode("astrolabe/release-manifest/v1"), sig), false);
  });
});
