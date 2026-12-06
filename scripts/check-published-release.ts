// After uploading a release: fetch what GitHub now serves and verify it the
// way an installed app will (G3 ruling Q2, release side).
//
//   node scripts/check-published-release.ts [--tag vX.Y.Z] [--download]
//
// Runs the updater's own check (electron/releaseFetch.ts findSignedRelease)
// against the release with that tag, under the REAL keys of
// keys/release-keys.txt (test keys never count): the manifest and its .hsig
// must be there and verify, the manifest must name the tag's version, and every
// asset it lists must be uploaded with the signed size. With --download, each
// asset is also fetched and its SHA-256 checked. Exit 0 only if all of that
// holds; a release that fails here is one every installed app will refuse.
//
//   --tag       defaults to v<package.json version>
//   --repo      defaults to ZahakJ/astrolabe
//   --api URL   a releases-API URL to use instead of GitHub's (tests)
//   --pins FILE defaults to keys/release-keys.txt (tests)

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePins } from "../electron/hs1.ts";
import { downloadVerifiedAsset, fetchBytes, findSignedRelease, type NetOpts } from "../electron/releaseFetch.ts";
import { isTestPin, UpdateRefused } from "../electron/releaseManifest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main(argv: string[]): Promise<number> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const version = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
  const tag = arg("--tag") ?? `v${version}`;
  const repo = arg("--repo") ?? "ZahakJ/astrolabe";
  const api = arg("--api") ?? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const pinsPath = arg("--pins") ?? path.join(root, "keys/release-keys.txt");
  const pins = parsePins(new Uint8Array(readFileSync(pinsPath))).filter((p) => !isTestPin(p));
  if (pins.length === 0) {
    console.error(`check-published-release: ${pinsPath} pins no release key`);
    return 1;
  }
  const net: NetOpts = { userAgent: "astrolabe-release-check", allowHttp: api.startsWith("http://127.0.0.1") };

  let result;
  try {
    // "0.0.0": any published version is newer, so the version rule cannot hide a problem.
    result = await findSignedRelease([api], "0.0.0", pins, net);
  } catch (err) {
    console.error(`check-published-release: ${tag} REFUSED: ${err instanceof UpdateRefused ? err.message : String(err)}`);
    return 1;
  }
  if (result.status !== "available") {
    console.error(`check-published-release: ${tag}: no release found`);
    return 1;
  }
  const { release } = result;
  if (release.tag !== tag) {
    console.error(`check-published-release: asked for ${tag}, the API answered ${release.tag}`);
    return 1;
  }
  const listed = JSON.parse(Buffer.from(await fetchBytes(api, 4 * 1024 * 1024, net)).toString("utf8")) as { assets?: { name?: unknown; size?: unknown }[] };
  const sizes = new Map((listed.assets ?? []).map((a) => [a.name, a.size]));
  let bad = 0;
  for (const a of release.manifest.assets) {
    if (!release.urls.has(a.name)) {
      console.error(`  MISSING  ${a.name} is signed but not uploaded`);
      bad += 1;
    } else if (sizes.get(a.name) !== a.size) {
      console.error(`  SIZE     ${a.name}: uploaded ${String(sizes.get(a.name))} bytes, signed ${a.size}`);
      bad += 1;
    }
  }
  if (bad === 0 && argv.includes("--download")) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "astrolabe-published-"));
    try {
      for (const a of release.manifest.assets) {
        try {
          await downloadVerifiedAsset(release, a, path.join(dir, a.name), net);
          console.log(`  ok       ${a.name} (SHA-256 matches)`);
        } catch (err) {
          console.error(`  BYTES    ${a.name}: ${String(err)}`);
          bad += 1;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (bad > 0) {
    console.error(`check-published-release: ${tag}: ${bad} problem(s); installed apps will refuse what does not match`);
    return 1;
  }
  console.log(`check-published-release: ${tag} verifies: signed manifest, ${release.manifest.assets.length} asset(s)${argv.includes("--download") ? ", bytes checked" : ", sizes checked"}`);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
