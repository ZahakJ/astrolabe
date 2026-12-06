// keys/release-keys.txt and the file generated from it, electron/release-keys.ts.
//
// The pin file holds only hsig's public test keys until the owner makes the
// real ones (~/astrolabe-hs1-keys.sh). The generator must never copy a test
// key into the build, and `--release` (run first by `npm --prefix desktop run
// dist`) must refuse to produce a build that pins no real key.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parsePins } from "../electron/hs1.ts";
import { isTestPin, TEST_KEY_FINGERPRINTS } from "../electron/releaseManifest.ts";
import { renderReleaseKeys } from "../scripts/gen-release-keys.ts";
import { freshKey, keyFromSeed, pinLine } from "./helpers/hs1sign.ts";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const gen = path.join(root, "scripts/gen-release-keys.ts");
const vectors = JSON.parse(readFileSync(path.join(root, "tests/fixtures/hs1/hs1-vectors.json"), "utf8")) as {
  keys: { name: string; seed_hex: string; fingerprint: string }[];
};

function run(args: string[]) {
  return spawnSync(process.execPath, [gen, ...args], { encoding: "utf8" });
}

describe("keys/release-keys.txt", () => {
  const text = readFileSync(path.join(root, "keys/release-keys.txt"));
  const pins = parsePins(text);

  it("parses under the HS1 pin grammar", () => {
    assert.ok(pins.length >= 2);
  });

  it("its test lines are exactly hsig's fixed test seeds, labelled test-*", () => {
    for (const name of ["desktop", "spare"]) {
      const k = keyFromSeed(new Uint8Array(Buffer.from(vectors.keys.find((x) => x.name === name)!.seed_hex, "hex")));
      const want = pinLine(k, `test-${name}`);
      assert.ok(text.toString("latin1").split("\n").includes(want), `missing ${want.slice(0, 80)}`);
    }
  });

  it("TEST_KEY_FINGERPRINTS is every key of the vector file", () => {
    assert.deepEqual([...TEST_KEY_FINGERPRINTS].sort(), vectors.keys.map((k) => k.fingerprint).sort());
  });

  it("electron/release-keys.ts is current", () => {
    const r = run([]);
    assert.equal(r.status, 0, r.stderr);
  });
});

describe("gen-release-keys", () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "astrolabe-keys-"));
  const testOnly = readFileSync(path.join(root, "keys/release-keys.txt"), "utf8");

  it("--release refuses a pin file with only test keys, and writes nothing", () => {
    const pins = path.join(work, "pins.txt");
    const out = path.join(work, "out.ts");
    writeFileSync(pins, testOnly);
    const r = run(["--release", "--pins", pins, "--out", out]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /REFUSED/);
    assert.throws(() => readFileSync(out));
  });

  it("--release refuses a test key under a real-looking label, and a real key labelled test", () => {
    const desktopSeed = keyFromSeed(new Uint8Array(Buffer.from(vectors.keys[0].seed_hex, "hex")));
    for (const body of [`${pinLine(desktopSeed, "desktop")}\n`, `${pinLine(freshKey(), "testing")}\n`]) {
      const pins = path.join(work, "pins2.txt");
      writeFileSync(pins, body);
      assert.equal(run(["--release", "--pins", pins, "--out", path.join(work, "o2.ts")]).status, 1);
    }
  });

  it("--release refuses a malformed pin file", () => {
    const pins = path.join(work, "pins3.txt");
    writeFileSync(pins, testOnly + "hs1 not-a-pin\n");
    assert.equal(run(["--release", "--pins", pins, "--out", path.join(work, "o3.ts")]).status, 2);
  });

  it("with a real key added (as the owner's script does), --release compiles in only the real keys", async () => {
    const d = freshKey();
    const s = freshKey();
    const pins = path.join(work, "pins4.txt");
    const out = path.join(work, "out4.ts");
    writeFileSync(pins, `${testOnly}${pinLine(d, "desktop")}\n${pinLine(s, "spare")}\n`);
    const r = run(["--release", "--pins", pins, "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const { RELEASE_PIN_FILE } = (await import(out)) as { RELEASE_PIN_FILE: string };
    const compiled = parsePins(new TextEncoder().encode(RELEASE_PIN_FILE));
    assert.deepEqual(compiled.map((p) => p.fingerprint), [d.fingerprint, s.fingerprint]);
    assert.ok(!compiled.some(isTestPin));
    rmSync(work, { recursive: true, force: true });
  });

  it("renders the committed state as an empty pin file", () => {
    const r = renderReleaseKeys(new TextEncoder().encode(testOnly));
    assert.equal(r.releaseKeys, 0);
    assert.match(r.text, /RELEASE_PIN_FILE: string = "";/);
  });
});
