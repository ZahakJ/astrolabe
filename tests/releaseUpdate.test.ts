// Signed desktop updates, end to end against a local fake of GitHub.
//
// A real HTTP server plays the releases API and the asset host; the updater's
// own network code (electron/releaseFetch.ts) asks it, verifies, downloads.
// The genuine release must install; every tampering must be refused, and a
// refusal at the manifest stage must happen before ANY asset byte is asked for.
//
// Keys: hsig's public test seeds (pinned here as the "build's" keys — only in
// this test; the generated electron/release-keys.ts never holds them) and the
// vector file's unpinned key.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { parsePins, type Pin } from "../electron/hs1.ts";
import { downloadVerifiedAsset, findSignedRelease, verifyStagedFile, type NetOpts, type VerifiedRelease } from "../electron/releaseFetch.ts";
import { tellRefusal, type RefusalMemory } from "../electron/updatePolicy.ts";
import {
  MANIFEST_CTX,
  MANIFEST_NAME,
  releasePins,
  renderManifest,
  SIGNATURE_NAME,
  UpdateRefused,
  type RefuseReason,
} from "../electron/releaseManifest.ts";
import { RELEASE_PIN_FILE } from "../electron/release-keys.ts";
import { freshKey, keyFromSeed, pinLine, sign, type TestKey } from "./helpers/hs1sign.ts";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/hs1/hs1-vectors.json", import.meta.url), "utf8")) as {
  keys: { name: string; seed_hex: string }[];
};
const seedOf = (name: string): TestKey => keyFromSeed(new Uint8Array(Buffer.from(vectors.keys.find((k) => k.name === name)!.seed_hex, "hex")));
const DESKTOP = seedOf("desktop");
const SPARE = seedOf("spare");
const UNPINNED = seedOf("unpinned");
const PINS: Pin[] = parsePins(new TextEncoder().encode(`${pinLine(DESKTOP, "desktop")}\n${pinLine(SPARE, "spare")}\n`));

const CURRENT = "3.46.3";
const ASSET = "Astrolabe-3.47.0.AppImage";
const NET: NetOpts = { userAgent: "astrolabe-test", allowHttp: true };

// ── the fake GitHub ──────────────────────────────────────────────────────────
let server: Server;
let base = "";
const files = new Map<string, Buffer>();
let latest: { tag_name: string; assets: { name: string; size?: number; browser_download_url: string }[] } = { tag_name: "", assets: [] };
const requests: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? "";
    requests.push(url);
    if (url === "/stall") return; // accepts, never answers
    if (url.startsWith("/dl-stall/")) {
      const body = files.get(decodeURIComponent(url.slice("/dl-stall/".length))) ?? Buffer.alloc(0);
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, body.length >> 1)); // half, then silence
      return;
    }
    if (url === "/api/latest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(latest));
      return;
    }
    if (url.startsWith("/redirect/")) {
      res.writeHead(302, { location: `/dl/${url.slice("/redirect/".length)}` });
      res.end();
      return;
    }
    const body = url.startsWith("/dl/") ? files.get(decodeURIComponent(url.slice(4))) : undefined;
    if (body === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  base = `http://127.0.0.1:${addr.port}`;
});
after(
  () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
);

let dir = "";
beforeEach(() => {
  files.clear();
  requests.length = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), "astrolabe-update-test-"));
});

const APPIMAGE = Buffer.from("#!/bin/sh\necho 'the genuine Astrolabe 3.47.0'\n".repeat(500));

interface ReleaseSpec {
  tag?: string;
  version?: string;
  asset?: Buffer; // what the host SERVES
  signedAsset?: Buffer; // what the manifest DESCRIBES
  key?: TestKey;
  ctx?: string;
  signature?: Uint8Array | null; // null: no .hsig in the release
  manifest?: string; // override the signed bytes
  tamperManifest?: (b: Buffer) => Buffer; // after signing
  redirectAsset?: boolean;
}

function publish(spec: ReleaseSpec = {}): void {
  const version = spec.version ?? "3.47.0";
  const signedAsset = spec.signedAsset ?? APPIMAGE;
  const text =
    spec.manifest ??
    renderManifest(version, [{ name: ASSET, size: signedAsset.length, sha256: createHash("sha256").update(signedAsset).digest("hex") }]);
  const manifest = Buffer.from(text);
  const sig = spec.signature === undefined ? sign(spec.key ?? DESKTOP, manifest, spec.ctx ?? MANIFEST_CTX) : spec.signature;
  files.set(MANIFEST_NAME, spec.tamperManifest ? spec.tamperManifest(manifest) : manifest);
  if (sig !== null) files.set(SIGNATURE_NAME, Buffer.from(sig));
  files.set(ASSET, spec.asset ?? APPIMAGE);
  const names = [ASSET, MANIFEST_NAME, ...(sig !== null ? [SIGNATURE_NAME] : []), "SHA256SUMS-3.47.0.txt"];
  latest = {
    tag_name: spec.tag ?? `v${version}`,
    assets: names.map((n) => ({
      name: n,
      size: (files.get(n) ?? Buffer.alloc(0)).length,
      browser_download_url: `${base}/${n === ASSET && spec.redirectAsset ? "redirect" : "dl"}/${encodeURIComponent(n)}`,
    })),
  };
}

async function check(pins: readonly Pin[] = PINS): Promise<VerifiedRelease> {
  const r = await findSignedRelease([`${base}/api/latest`], CURRENT, pins, NET);
  assert.equal(r.status, "available");
  return r.release;
}

async function refusedAtCheck(reason: RefuseReason, pins: readonly Pin[] = PINS): Promise<void> {
  await assert.rejects(findSignedRelease([`${base}/api/latest`], CURRENT, pins, NET), (err: unknown) => {
    assert.ok(err instanceof UpdateRefused, `expected UpdateRefused, got ${String(err)}`);
    assert.equal(err.reason, reason);
    return true;
  });
  assert.ok(!requests.some((u) => u.includes(encodeURIComponent(ASSET))), `an asset was requested before the refusal: ${requests.join(" ")}`);
}

async function install(release: VerifiedRelease): Promise<string> {
  const to = path.join(dir, `.${ASSET}.part`);
  const entry = release.manifest.assets.find((a) => a.name === ASSET);
  assert.ok(entry);
  await downloadVerifiedAsset(release, entry, to, NET);
  return to;
}

async function refusedAtDownload(release: VerifiedRelease): Promise<void> {
  const to = path.join(dir, `.${ASSET}.part`);
  await assert.rejects(install(release), (err: unknown) => {
    assert.ok(err instanceof UpdateRefused, `expected UpdateRefused, got ${String(err)}`);
    assert.equal(err.reason, "asset-mismatch");
    return true;
  });
  assert.equal(existsSync(to), false, "a refused download must not stay on disk");
}

describe("signed updates: the genuine release", () => {
  it("verifies, downloads, and the staged file is byte for byte the release", async () => {
    publish();
    const release = await check();
    assert.equal(release.version, "3.47.0");
    const file = await install(release);
    assert.deepEqual(readFileSync(file), APPIMAGE);
    rmSync(dir, { recursive: true, force: true });
  });

  it("is signed by either pinned key (the spare too)", async () => {
    publish({ key: SPARE });
    assert.equal((await check()).version, "3.47.0");
  });

  it("follows the asset host's redirect", async () => {
    publish({ redirectAsset: true });
    await install(await check());
  });

  it("an older or equal tag is simply current, and nothing else is fetched", async () => {
    publish({ version: "3.46.3" });
    const r = await findSignedRelease([`${base}/api/latest`], CURRENT, PINS, NET);
    assert.equal(r.status, "current");
    assert.deepEqual(requests, ["/api/latest"]);
  });
});

describe("signed updates: tampering is refused", () => {
  it("a flipped byte in the asset (right size, wrong bytes)", async () => {
    const bad = Buffer.from(APPIMAGE);
    bad[1000] ^= 0x01;
    publish({ asset: bad });
    await refusedAtDownload(await check());
  });

  it("an asset longer than the signed size (stopped mid-stream)", async () => {
    publish({ asset: Buffer.concat([APPIMAGE, Buffer.from("payload")]) });
    await refusedAtDownload(await check());
  });

  it("a flipped byte in the manifest", async () => {
    publish({
      tamperManifest: (b) => {
        const c = Buffer.from(b);
        c[c.indexOf("3.47.0") + 4] ^= 0x01; // 3.47.0 -> 3.47.1
        return c;
      },
    });
    await refusedAtCheck("bad-signature");
  });

  it("a manifest pointing at a different asset digest (re-signed by nobody)", async () => {
    publish({
      tamperManifest: (b) => Buffer.from(b.toString().replace(/"sha256": "[0-9a-f]{64}"/, `"sha256": "${"0".repeat(64)}"`)),
    });
    await refusedAtCheck("bad-signature");
  });

  it("a missing .hsig", async () => {
    publish({ signature: null });
    await refusedAtCheck("unsigned");
  });

  it("an empty, truncated or oversized .hsig", async () => {
    const good = sign(DESKTOP, Buffer.from(renderManifest("3.47.0", [{ name: ASSET, size: APPIMAGE.length, sha256: createHash("sha256").update(APPIMAGE).digest("hex") }])), MANIFEST_CTX);
    for (const sig of [new Uint8Array(0), good.subarray(0, good.length - 1), new Uint8Array(Buffer.concat([good, Buffer.alloc(1)])), new Uint8Array(Buffer.concat([good, Buffer.alloc(1 << 20)]))]) {
      requests.length = 0;
      publish({ signature: sig });
      await refusedAtCheck("bad-signature");
    }
  });

  it("a signature made for another context (Concord's release sums)", async () => {
    publish({ ctx: "concord/release-sums/v2" });
    await refusedAtCheck("bad-signature");
  });

  it("a signature made for a test context, checked in release mode", async () => {
    publish({ ctx: "test/release-manifest/v1" });
    await refusedAtCheck("bad-signature");
  });

  it("a signature by a key this build does not pin", async () => {
    publish({ key: UNPINNED });
    await refusedAtCheck("bad-signature");
    requests.length = 0;
    publish({ key: freshKey() });
    await refusedAtCheck("bad-signature");
  });

  it("a genuinely signed downgrade: the manifest names the running version or older", async () => {
    for (const version of ["3.46.3", "3.46.2", "2.0.0"]) {
      requests.length = 0;
      publish({ version, tag: "v3.47.0" });
      await refusedAtCheck("not-newer");
    }
  });

  it("a genuinely signed manifest replayed under another release's tag", async () => {
    publish({ version: "3.48.0", tag: "v3.47.0" });
    await refusedAtCheck("tag-mismatch");
  });

  it("signed bytes that are not a manifest this build reads", async () => {
    for (const manifest of [
      "not json",
      JSON.stringify({ format: "astrolabe-release-manifest/v1", version: "3.47.0", assets: [] }),
      JSON.stringify({ format: "astrolabe-release-manifest/v1", version: "3.47.0", assets: [{ name: "../../.bashrc", size: 1, sha256: "0".repeat(64) }] }),
      JSON.stringify({ format: "astrolabe-release-manifest/v1", version: "3.47.0", extra: 1, assets: [{ name: ASSET, size: 1, sha256: "0".repeat(64) }] }),
      JSON.stringify({ format: "astrolabe-release-manifest/v1", version: "3.47", assets: [{ name: ASSET, size: 1, sha256: "0".repeat(64) }] }),
    ]) {
      requests.length = 0;
      publish({ manifest });
      await refusedAtCheck("bad-manifest");
    }
  });

  it("a build with no release key refuses everything, even a valid signature", async () => {
    publish();
    await refusedAtCheck("no-keys", []);
    assert.deepEqual(requests, ["/api/latest"]);
  });

  it("plain http is refused unless a test allows it", async () => {
    publish();
    await assert.rejects(findSignedRelease([`${base}/api/latest`], CURRENT, PINS, { userAgent: "t" }), /non-https/);
  });
});

describe("the keys compiled into this build", () => {
  it("hold no test key; with none made yet, the build refuses every update", () => {
    const pins = releasePins(RELEASE_PIN_FILE);
    for (const p of pins) assert.ok(!["desktop", "spare"].some((n) => p.fingerprint === seedOf(n).fingerprint));
    if (RELEASE_PIN_FILE === "") assert.deepEqual(pins, []);
  });

  it("releasePins refuses a pin file that holds a test key, or that does not parse", () => {
    assert.deepEqual(releasePins(""), []);
    assert.deepEqual(releasePins(`${pinLine(DESKTOP, "desktop")}\n`), []); // a public test seed, any label
    assert.deepEqual(releasePins(`${pinLine(freshKey(), "test-ci")}\n`), []); // a test label
    assert.deepEqual(releasePins(`${pinLine(freshKey(), "desktop")}\n${pinLine(SPARE, "spare")}\n`), []); // one bad apple
    assert.deepEqual(releasePins("hs1 garbage\n"), []);
    const real = freshKey();
    assert.equal(releasePins(`${pinLine(real, "desktop")}\n`)[0]?.fingerprint, real.fingerprint);
  });
});

// The release side: scripts/release-manifest.ts signs with the real hsig (Go)
// and the app's verifier (TypeScript) must accept exactly that output. Needs
// the hsig binary: $HSIG, or `hsig` on PATH.
describe("a stalled server never freezes the updater (G3 F2)", () => {
  const FAST: NetOpts = { ...NET, timeoutMs: 300 };

  it("a releases endpoint that accepts and never answers is a timeout, not a hang", async () => {
    const t0 = Date.now();
    await assert.rejects(findSignedRelease([`${base}/stall`], CURRENT, PINS, FAST), /timed out|stalled/);
    assert.ok(Date.now() - t0 < 5000);
  });

  it("an asset that stops mid-body is a timeout, and the partial file is deleted", async () => {
    publish();
    const release = await check();
    release.urls.set(ASSET, `${base}/dl-stall/${encodeURIComponent(ASSET)}`);
    const to = path.join(dir, `.${ASSET}.part`);
    const entry = release.manifest.assets[0];
    await assert.rejects(downloadVerifiedAsset(release, entry, to, FAST), (err: unknown) => {
      assert.ok(!(err instanceof UpdateRefused), "a stall is a network failure, not a forgery");
      assert.match(String(err), /timed out|stalled/);
      return true;
    });
    assert.equal(existsSync(to), false);
  });
});

describe("the staged file is checked again before it is used (G3 F3)", () => {
  it("a file swapped after download is refused and deleted at install time", async () => {
    publish();
    const release = await check();
    const file = await install(release);
    const entry = release.manifest.assets[0];
    await verifyStagedFile(file, entry); // untouched: fine
    const evil = Buffer.from(APPIMAGE);
    evil[0] ^= 0xff;
    writeFileSync(file, evil);
    await assert.rejects(verifyStagedFile(file, entry), (err: unknown) => err instanceof UpdateRefused && err.reason === "asset-mismatch");
    assert.equal(existsSync(file), false);
  });

  it("a staged path replaced by a symlink (even to the genuine bytes) is refused", async () => {
    publish();
    const release = await check();
    const file = await install(release);
    const genuine = path.join(dir, "genuine-copy");
    writeFileSync(genuine, APPIMAGE);
    rmSync(file);
    symlinkSync(genuine, file);
    await assert.rejects(verifyStagedFile(file, release.manifest.assets[0]), UpdateRefused);
  });

  it("a symlink planted at the staging name is never written through", async () => {
    publish();
    const release = await check();
    const victim = path.join(dir, "victim");
    writeFileSync(victim, "do not overwrite");
    const to = path.join(dir, `.${ASSET}.part`);
    symlinkSync(victim, to);
    await downloadVerifiedAsset(release, release.manifest.assets[0], to, NET);
    assert.equal(readFileSync(victim, "utf8"), "do not overwrite");
    assert.ok(lstatSync(to).isFile());
  });
});

describe("which refusals the six-hour timer says out loud (G3 F1)", () => {
  const mem = (): RefusalMemory => ({ told: new Set(), unsignedSeen: new Set() });

  it("bad-signature, bad-manifest, tag-mismatch, not-newer: once per tag per launch", () => {
    for (const reason of ["bad-signature", "bad-manifest", "tag-mismatch", "not-newer"] as const) {
      const m = mem();
      assert.equal(tellRefusal({ reason, tag: "v3.47.0", manual: false }, m), true, reason);
      assert.equal(tellRefusal({ reason, tag: "v3.47.0", manual: false }, m), false, reason);
      assert.equal(tellRefusal({ reason, tag: "v3.47.1", manual: false }, m), true, reason);
    }
  });

  it("unsigned: quiet on first sighting (assets still uploading), said when the same tag is still unsigned next tick, then once", () => {
    const m = mem();
    assert.equal(tellRefusal({ reason: "unsigned", tag: "v3.47.0", manual: false }, m), false);
    assert.equal(tellRefusal({ reason: "unsigned", tag: "v3.47.0", manual: false }, m), true);
    assert.equal(tellRefusal({ reason: "unsigned", tag: "v3.47.0", manual: false }, m), false);
    assert.equal(tellRefusal({ reason: "unsigned", tag: "v3.48.0", manual: false }, m), false);
  });

  it("no-keys (a dev build) stays quiet on the timer", () => {
    const m = mem();
    for (let i = 0; i < 3; i += 1) assert.equal(tellRefusal({ reason: "no-keys", tag: "v3.47.0", manual: false }, m), false);
  });

  it("a person who asked is always answered", () => {
    const m = mem();
    for (const reason of ["no-keys", "unsigned", "bad-signature", "not-newer"] as const) {
      assert.equal(tellRefusal({ reason, tag: "v3.47.0", manual: true }, m), true);
      assert.equal(tellRefusal({ reason, tag: "v3.47.0", manual: true }, m), true);
    }
  });

  it("findSignedRelease's refusals carry the tag they refused", async () => {
    publish({ key: UNPINNED });
    await assert.rejects(findSignedRelease([`${base}/api/latest`], CURRENT, PINS, NET), (err: unknown) => err instanceof UpdateRefused && err.tag === "v3.47.0");
  });
});

describe("check-published-release: the release-side check after upload", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const script = path.join(root, "scripts/check-published-release.ts");
  const run = async (args: string[]): Promise<{ code: number; out: string }> => {
    try {
      const r = await promisify(execFile)(process.execPath, [script, ...args]);
      return { code: 0, out: r.stdout + r.stderr };
    } catch (err) {
      const e = err as { code: number; stdout: string; stderr: string };
      return { code: e.code, out: e.stdout + e.stderr };
    }
  };
  const real = freshKey();
  let pinsFile = "";
  before(() => {
    pinsFile = path.join(mkdtempSync(path.join(os.tmpdir(), "astrolabe-pub-")), "pins.txt");
    writeFileSync(pinsFile, `${pinLine(real, "desktop")}\n`);
  });

  it("passes a correctly published release, sizes and (with --download) bytes", async () => {
    publish({ key: real });
    const r = await run(["--tag", "v3.47.0", "--api", `${base}/api/latest`, "--pins", pinsFile, "--download"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /verifies/);
  });

  it("fails a release signed by a key the build does not pin, or not signed at all", async () => {
    publish({ key: UNPINNED });
    assert.equal((await run(["--tag", "v3.47.0", "--api", `${base}/api/latest`, "--pins", pinsFile])).code, 1);
    publish({ key: real, signature: null });
    assert.equal((await run(["--tag", "v3.47.0", "--api", `${base}/api/latest`, "--pins", pinsFile])).code, 1);
  });

  it("fails an uploaded asset whose bytes differ from the signed ones", async () => {
    const bad = Buffer.from(APPIMAGE);
    bad[7] ^= 1;
    publish({ key: real, asset: bad });
    const r = await run(["--tag", "v3.47.0", "--api", `${base}/api/latest`, "--pins", pinsFile, "--download"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /BYTES/);
  });

  it("refuses to count test keys as release keys", async () => {
    publish();
    const testPins = path.join(path.dirname(pinsFile), "test-pins.txt");
    writeFileSync(testPins, `${pinLine(DESKTOP, "desktop")}\n`);
    const r = await run(["--tag", "v3.47.0", "--api", `${base}/api/latest`, "--pins", testPins]);
    assert.equal(r.code, 1);
    assert.match(r.out, /pins no release key/);
  });
});

describe("release script + hsig interop", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const hsig = process.env.HSIG ?? "hsig";
  const haveHsig = spawnSync(hsig, [], { encoding: "utf8" }).error === undefined;

  it("refuses to sign when the pin file holds only test keys, and never calls hsig", () => {
    const work = mkdtempSync(path.join(os.tmpdir(), "astrolabe-release-"));
    writeFileSync(path.join(work, ASSET), APPIMAGE);
    const r = spawnSync(process.execPath, [path.join(root, "scripts/release-manifest.ts"), "--hsig", "/nonexistent/hsig", "--version", "3.47.0", path.join(work, ASSET)], { encoding: "utf8" });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /pins no release key/);
    assert.equal(existsSync(path.join(work, MANIFEST_NAME)), false);
    rmSync(work, { recursive: true, force: true });
  });

  it("hsig-signed manifest from the release script verifies and installs; a key not pinned is caught by the script", { skip: haveHsig ? false : "hsig not found ($HSIG or PATH)" }, async () => {
    const work = mkdtempSync(path.join(os.tmpdir(), "astrolabe-release-"));
    try {
      const k = freshKey();
      const keyFile = path.join(work, "ci.hs1key");
      writeFileSync(keyFile, k.seed, { mode: 0o600 });
      chmodSync(keyFile, 0o600);
      const pinsFile = path.join(work, "pins.txt");
      writeFileSync(pinsFile, `${pinLine(k, "ci")}\n`);
      const out = spawnSync(hsig, ["pub", keyFile], { encoding: "utf8" });
      assert.equal(out.stdout.trim().split(" ").slice(0, 3).join(" "), pinLine(k, "ci").split(" ").slice(0, 3).join(" "), "hsig and the test agree on the public key");
      writeFileSync(path.join(work, ASSET), APPIMAGE);
      const r = spawnSync(
        process.execPath,
        [path.join(root, "scripts/release-manifest.ts"), "--hsig", hsig, "--key", keyFile, "--pins", pinsFile, "--version", "3.47.0", path.join(work, ASSET)],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const manifest = readFileSync(path.join(work, MANIFEST_NAME));
      const sig = readFileSync(path.join(work, SIGNATURE_NAME));
      publish({ manifest: manifest.toString(), signature: sig });
      const pins = parsePins(readFileSync(pinsFile));
      const release = await check(pins);
      assert.deepEqual(readFileSync(await install(release)), APPIMAGE);

      // The same script with a pin file that does not hold the signing key
      // deletes the signature instead of leaving it to be uploaded.
      writeFileSync(pinsFile, `${pinLine(freshKey(), "other")}\n`);
      const r2 = spawnSync(
        process.execPath,
        [path.join(root, "scripts/release-manifest.ts"), "--hsig", hsig, "--key", keyFile, "--pins", pinsFile, "--version", "3.47.0", path.join(work, ASSET)],
        { encoding: "utf8" },
      );
      assert.equal(r2.status, 1);
      assert.match(r2.stderr, /not a pinned release key/);
      assert.equal(existsSync(path.join(work, SIGNATURE_NAME)), false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
