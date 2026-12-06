// Write and sign a desktop release's manifest.
//
//   node scripts/release-manifest.ts [--version X.Y.Z] [--key FILE] [--hsig BIN] [--out DIR] ASSET...
//
// Writes DIR/release-manifest.json (version; per asset its name, size and
// SHA-256) and signs it with `hsig sign --key FILE --ctx astrolabe/release-manifest/v1`,
// which writes DIR/release-manifest.json.hsig. Upload both with the assets;
// the desktop updater refuses a release without them (electron/releaseFetch.ts).
//
//   --version  defaults to package.json's version
//   --key      defaults to $ASTROLABE_RELEASE_KEY, then ~/.config/astrolabe-release/desktop.hs1key
//              (outside ~/.config/astrolabe, which is the app's own data folder: resetting
//              the app must never touch the release key)
//   --hsig     defaults to $HSIG, then `hsig` on PATH
//   --out      defaults to the first asset's directory
//   --pins     defaults to keys/release-keys.txt (tests only)
//
// This script never reads the key: it passes the path to hsig, which owns the
// key's handling (mode checks, no echo, core dumps off). Before signing it
// refuses when the pin file holds no real release key, and after signing it
// verifies the signature under the real pinned keys, so a manifest signed with
// a key the build does not trust is deleted rather than uploaded.
//
// Keep publishing SHA256SUMS-<version>.txt beside these: builds before signed
// updates (3.46.x and older) still check the download against it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePins, verifyPinned } from "../electron/hs1.ts";
import { isTestPin, MANIFEST_CTX, MANIFEST_NAME, parseManifest, renderManifest, SIGNATURE_NAME, type ManifestAsset } from "../electron/releaseManifest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

function fail(msg: string, code = 1): never {
  console.error(`release-manifest: ${msg}`);
  process.exit(code);
}

async function main(argv: string[]): Promise<void> {
  const opts = new Map<string, string>();
  const files: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (["--version", "--key", "--hsig", "--out", "--pins"].includes(a)) {
      if (argv[i + 1] === undefined) fail(`${a} needs a value`, 2);
      opts.set(a, argv[++i]);
    } else if (a.startsWith("--")) fail(`unknown option ${a}`, 2);
    else files.push(a);
  }
  if (files.length === 0) fail("no assets given", 2);

  const pinsPath = opts.get("--pins") ?? path.join(root, "keys/release-keys.txt");
  let realPins;
  try {
    realPins = parsePins(new Uint8Array(readFileSync(pinsPath))).filter((p) => !isTestPin(p));
  } catch (err) {
    fail(`${pinsPath}: ${(err as Error).message}`);
  }
  if (realPins.length === 0) fail(`${pinsPath} pins no release key; nothing signed. The owner runs ~/astrolabe-hs1-keys.sh first.`);

  const version = opts.get("--version") ?? (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
  const key = opts.get("--key") ?? process.env.ASTROLABE_RELEASE_KEY ?? path.join(os.homedir(), ".config/astrolabe-release/desktop.hs1key");
  const hsig = opts.get("--hsig") ?? process.env.HSIG ?? "hsig";
  const outDir = opts.get("--out") ?? path.dirname(path.resolve(files[0]));

  const assets: ManifestAsset[] = [];
  for (const f of files) {
    const st = statSync(f);
    if (!st.isFile()) fail(`${f} is not a file`, 2);
    assets.push({ name: path.basename(f), size: st.size, sha256: await sha256File(f) });
  }
  let text: string;
  try {
    text = renderManifest(version, assets);
  } catch (err) {
    fail(`cannot write a manifest for these assets: ${(err as Error).message}`, 2);
  }
  const manifestPath = path.join(outDir, MANIFEST_NAME);
  const sigPath = path.join(outDir, SIGNATURE_NAME);
  rmSync(sigPath, { force: true });
  writeFileSync(manifestPath, text);

  // hsig reads the key; this process only names it.
  try {
    execFileSync(hsig, ["sign", "--key", key, "--ctx", MANIFEST_CTX, manifestPath], { stdio: ["ignore", "inherit", "inherit"] });
  } catch {
    rmSync(sigPath, { force: true });
    fail("hsig sign failed; nothing to upload");
  }

  const signed = new Uint8Array(readFileSync(manifestPath));
  const pin = verifyPinned(realPins, signed, MANIFEST_CTX, new Uint8Array(readFileSync(sigPath)), "release");
  if (pin === null) {
    rmSync(sigPath, { force: true });
    fail(`the signature does not verify under the keys in ${pinsPath}; the key used is not a pinned release key. Signature deleted.`);
  }
  parseManifest(signed);
  console.log(`release-manifest: ${version}, ${assets.length} asset(s), signed by ${pin.label} ${pin.fingerprint}`);
  console.log(`  ${manifestPath}\n  ${sigPath}`);
}

await main(process.argv.slice(2));
