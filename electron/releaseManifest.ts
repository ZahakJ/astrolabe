// The signed release manifest: what a desktop update must match before any
// byte of it is downloaded, and the keys that may sign it.
//
// A release carries `release-manifest.json` (the version and, per asset, its
// name, size and SHA-256) and `release-manifest.json.hsig`, an HS1 signature
// over the manifest's exact bytes in the context `astrolabe/release-manifest/v1`
// (electron/hs1.ts). The updater (electron/releaseFetch.ts, electron/update.ts)
// verifies the signature under the keys compiled into this build, parses the
// manifest it verified, refuses a version that is not newer than the running
// one, and only then fetches an asset, which must then match the manifest's
// size and digest. There is no unsigned path and no older format to fall back
// to (design 1.6: Astrolabe has no legacy).
//
// Electron-free on purpose: `node --test` imports it directly.

import { Hs1Error, parsePins, verifyPinned, type Pin } from "./hs1.ts";
import { newer } from "./updatePolicy.ts";

export const MANIFEST_CTX = "astrolabe/release-manifest/v1";
export const MANIFEST_NAME = "release-manifest.json";
export const SIGNATURE_NAME = "release-manifest.json.hsig";
export const MANIFEST_FORMAT = "astrolabe-release-manifest/v1";
/** A manifest is a few hundred bytes; anything near this is not one. */
export const MANIFEST_MAX_BYTES = 64 * 1024;

/** The keys of hsig's vector file (hs1-vectors.json, generated from fixed
 *  PUBLIC seeds). Anyone can sign with them, so a build must never trust them:
 *  the generator leaves them out of electron/release-keys.ts, and
 *  `releasePins` refuses an embedded pin file that holds one anyway. */
export const TEST_KEY_FINGERPRINTS: readonly string[] = [
  "f5c64072749870718394df9a06a384e58e3adf6e6ae897fb1cc5da9c4d3867a0",
  "b7fdbc764f72752241caacd09625e870ac3bb101d3e2610074e7dcb493fc13be",
  "a5ecb63533defb6004dc39767e5b5d960392918d78a92e03c4c3c9ccc633dbc7",
];

/** A test pin: one of the public-seed keys, or any key labelled `test…`. */
export function isTestPin(pin: Pick<Pin, "fingerprint" | "label">): boolean {
  return TEST_KEY_FINGERPRINTS.includes(pin.fingerprint) || /^test/i.test(pin.label);
}

/** The keys this build trusts, from the pin file compiled into it
 *  (electron/release-keys.ts). An empty file (no release key made yet) or one
 *  that fails to parse or holds a test key gives NO keys, and with no keys
 *  every update is refused. */
export function releasePins(pinFile: string): Pin[] {
  if (pinFile === "") return [];
  let pins: Pin[];
  try {
    pins = parsePins(new TextEncoder().encode(pinFile));
  } catch (err) {
    if (err instanceof Hs1Error) return [];
    throw err;
  }
  return pins.some(isTestPin) ? [] : pins;
}

export interface ManifestAsset {
  name: string;
  size: number;
  sha256: string;
}
export interface ReleaseManifest {
  version: string;
  assets: ManifestAsset[];
}

/** Why an update was refused. Network failures are ordinary errors; these are
 *  the answers of the checks themselves. */
export type RefuseReason =
  | "no-keys" // this build pins no release key
  | "unsigned" // the release has no manifest or no signature
  | "bad-signature" // the signature does not verify under a pinned key
  | "bad-manifest" // signed, but not a manifest this build reads
  | "not-newer" // signed, but not newer than the running version
  | "tag-mismatch" // the release's tag names another version than its manifest
  | "no-asset" // the manifest or the release lacks this build's asset
  | "asset-mismatch"; // the downloaded asset differs from the manifest

export class UpdateRefused extends Error {
  readonly reason: RefuseReason;
  /** The release tag that was refused, when the refusal concerns one. */
  tag?: string;
  constructor(reason: RefuseReason, detail: string) {
    super(`update refused (${reason}): ${detail}`);
    this.reason = reason;
  }
}

const VERSION = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
const SHA256 = /^[0-9a-f]{64}$/;

function exactKeys(o: unknown, keys: string[]): o is Record<string, unknown> {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return false;
  const have = Object.keys(o).sort();
  return have.length === keys.length && [...keys].sort().every((k, i) => have[i] === k);
}

/** Parse manifest bytes that have ALREADY been verified. Strict: exact keys,
 *  a plain x.y.z version, 1 to 64 assets with safe, distinct names, positive
 *  sizes and lower-case hex digests. */
export function parseManifest(bytes: Uint8Array): ReleaseManifest {
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new UpdateRefused("bad-manifest", "not JSON");
  }
  if (!exactKeys(doc, ["format", "version", "assets"])) throw new UpdateRefused("bad-manifest", "unexpected fields");
  if (doc.format !== MANIFEST_FORMAT) throw new UpdateRefused("bad-manifest", "unknown format");
  if (typeof doc.version !== "string" || !VERSION.test(doc.version)) throw new UpdateRefused("bad-manifest", "bad version");
  if (!Array.isArray(doc.assets) || doc.assets.length < 1 || doc.assets.length > 64) throw new UpdateRefused("bad-manifest", "bad asset list");
  const assets: ManifestAsset[] = [];
  for (const a of doc.assets as unknown[]) {
    if (!exactKeys(a, ["name", "size", "sha256"])) throw new UpdateRefused("bad-manifest", "bad asset entry");
    const { name, size, sha256 } = a;
    if (typeof name !== "string" || !ASSET_NAME.test(name) || name.includes("..")) throw new UpdateRefused("bad-manifest", "bad asset name");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) throw new UpdateRefused("bad-manifest", "bad asset size");
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new UpdateRefused("bad-manifest", "bad asset digest");
    if (assets.some((x) => x.name === name)) throw new UpdateRefused("bad-manifest", "duplicate asset name");
    assets.push({ name, size, sha256 });
  }
  return { version: doc.version, assets };
}

/** Verify, then parse, then compare versions — in that order, so nothing
 *  unsigned is ever parsed. `current` is the running build's version. */
export function verifyManifest(pins: readonly Pin[], manifest: Uint8Array, signature: Uint8Array, current: string): ReleaseManifest {
  if (pins.length === 0) throw new UpdateRefused("no-keys", "this build pins no release key");
  if (verifyPinned(pins, manifest, MANIFEST_CTX, signature, "release") === null) {
    throw new UpdateRefused("bad-signature", "the manifest signature does not verify under a pinned key");
  }
  const m = parseManifest(manifest);
  if (!newer(m.version, current)) throw new UpdateRefused("not-newer", `${m.version} is not newer than ${current}`);
  return m;
}

/** Render a manifest the way the release script writes it (the bytes that get
 *  signed). Assets sorted by name so the same release gives the same bytes. */
export function renderManifest(version: string, assets: ManifestAsset[]): string {
  const sorted = [...assets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const doc = { format: MANIFEST_FORMAT, version, assets: sorted.map((a) => ({ name: a.name, size: a.size, sha256: a.sha256 })) };
  const text = JSON.stringify(doc, null, 2) + "\n";
  parseManifest(new TextEncoder().encode(text)); // the writer obeys the reader
  return text;
}
