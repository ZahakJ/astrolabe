// The update's network half: ask the releases API, fetch and verify the signed
// manifest, and download one asset against it. Electron-free (no `app`, no
// `shell`), so tests/releaseUpdate.test.ts can run the whole flow against a
// local server; electron/update.ts supplies the URLs and the user agent.
//
// The order is the security argument:
//   1. the releases API says which release is newest (unsigned; it only
//      points);
//   2. `release-manifest.json` and its `.hsig` are fetched, capped in size,
//      and the signature is checked under the pinned keys BEFORE the manifest
//      is parsed (electron/releaseManifest.ts);
//   3. the manifest's version must be newer than the running one and agree
//      with the release's tag;
//   4. only then may an asset be fetched, never more bytes than the manifest
//      states, and it is kept only if its size and SHA-256 match the manifest.
// Any failure refuses the update. There is no unsigned fallback.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import type { IncomingMessage } from "node:http";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import type { Pin } from "./hs1.ts";
import { BLOB_LEN } from "./hs1.ts";
import {
  MANIFEST_MAX_BYTES,
  MANIFEST_NAME,
  SIGNATURE_NAME,
  UpdateRefused,
  verifyManifest,
  type ManifestAsset,
  type ReleaseManifest,
} from "./releaseManifest.ts";
import { newer } from "./updatePolicy.ts";

export interface NetOpts {
  userAgent: string;
  /** Plain http:// is refused unless this is set. Only tests set it. */
  allowHttp?: boolean;
}

export interface GithubAsset {
  name?: unknown;
  browser_download_url?: unknown;
}

export interface VerifiedRelease {
  tag: string;
  /** The version the SIGNED manifest names. */
  version: string;
  manifest: ReleaseManifest;
  /** Download URL per asset name, from the (unsigned) releases API. The
   *  bytes behind them are checked against `manifest`, so the URL itself is
   *  not trusted. */
  urls: Map<string, string>;
}

export type CheckResult = { status: "current"; tag: string } | { status: "available"; release: VerifiedRelease };

function getter(url: string, opts: NetOpts): typeof httpsGet {
  const u = new URL(url);
  if (u.protocol === "https:") return httpsGet;
  if (u.protocol === "http:" && opts.allowHttp === true) return httpGet as unknown as typeof httpsGet;
  throw new Error(`refusing a non-https URL: ${u.protocol}`);
}

/** GET with redirects followed by hand (GitHub's asset downloads bounce
 *  through one), resolving the response once it is a 200. */
function open(url: string, opts: NetOpts, accept: string | undefined, depth = 0): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (depth > 4) {
      reject(new Error("too many redirects"));
      return;
    }
    let get: typeof httpsGet;
    try {
      get = getter(url, opts);
    } catch (err) {
      reject(err);
      return;
    }
    const headers: Record<string, string> = { "user-agent": opts.userAgent };
    if (accept) headers.accept = accept;
    const req = get(url, { headers }, (res) => {
      const where = res.headers.location;
      if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400 && where) {
        res.resume();
        resolve(open(new URL(where, url).toString(), opts, accept, depth + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`GET ${new URL(url).pathname}: HTTP ${res.statusCode}`));
        return;
      }
      resolve(res);
    });
    req.on("error", reject);
  });
}

/** The whole body, refused past `max` bytes. */
export async function fetchBytes(url: string, max: number, opts: NetOpts, accept?: string): Promise<Uint8Array> {
  const res = await open(url, opts, accept);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    res.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        res.destroy();
        reject(new Error(`response larger than ${max} bytes`));
        return;
      }
      chunks.push(c);
    });
    res.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    res.on("error", reject);
  });
}

/** Ask the releases API (each URL in turn until one answers) and, when the
 *  newest release is newer than `current`, verify its signed manifest. */
export async function findSignedRelease(apiUrls: string[], current: string, pins: readonly Pin[], opts: NetOpts): Promise<CheckResult> {
  let release: { tag_name?: unknown; assets?: unknown } | null = null;
  let lastErr: unknown = null;
  for (const api of apiUrls) {
    try {
      release = JSON.parse(Buffer.from(await fetchBytes(api, 4 * 1024 * 1024, opts, "application/vnd.github+json")).toString("utf8"));
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (release === null) throw lastErr ?? new Error("no releases endpoint answered");
  const tag = typeof release.tag_name === "string" ? release.tag_name : "";
  if (!tag || !newer(tag, current)) return { status: "current", tag };

  if (pins.length === 0) throw new UpdateRefused("no-keys", "this build pins no release key");
  const urls = new Map<string, string>();
  for (const a of Array.isArray(release.assets) ? (release.assets as GithubAsset[]) : []) {
    if (typeof a?.name === "string" && typeof a.browser_download_url === "string" && !urls.has(a.name)) urls.set(a.name, a.browser_download_url);
  }
  const mUrl = urls.get(MANIFEST_NAME);
  const sUrl = urls.get(SIGNATURE_NAME);
  if (mUrl === undefined || sUrl === undefined) throw new UpdateRefused("unsigned", `release ${tag} carries no signed manifest`);
  const manifestBytes = await fetchBytes(mUrl, MANIFEST_MAX_BYTES, opts);
  // One byte over a blob's size is enough to know it is not one; the verifier
  // refuses any length but BLOB_LEN.
  const signature = await fetchBytes(sUrl, BLOB_LEN + 1, opts).catch((err: unknown) => {
    if (err instanceof Error && /larger than/.test(err.message)) return new Uint8Array(0);
    throw err;
  });
  const manifest = verifyManifest(pins, manifestBytes, signature, current);
  if (tag.replace(/^v/, "") !== manifest.version) {
    throw new UpdateRefused("tag-mismatch", `release ${tag} carries the manifest of ${manifest.version}`);
  }
  return { status: "available", release: { tag, version: manifest.version, manifest, urls } };
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

/** Download `asset` of a verified release to `to`. Never writes more than the
 *  manifest's size; keeps the file only if size and SHA-256 match it, and
 *  otherwise deletes it and throws UpdateRefused("asset-mismatch"). */
export async function downloadVerifiedAsset(
  release: VerifiedRelease,
  asset: ManifestAsset,
  to: string,
  opts: NetOpts,
  onProgress?: (bytes: number) => void,
): Promise<void> {
  const entry = release.manifest.assets.find((a) => a.name === asset.name);
  const url = release.urls.get(asset.name);
  if (entry === undefined || url === undefined) throw new UpdateRefused("no-asset", `no ${asset.name} in release ${release.tag}`);
  try {
    const res = await open(url, opts, undefined);
    const bytes = await new Promise<number>((resolve, reject) => {
      const out = createWriteStream(to, { mode: 0o600 });
      let n = 0;
      let over = false;
      res.on("data", (c: Buffer) => {
        n += c.length;
        if (n > entry.size && !over) {
          over = true;
          res.unpipe(out);
          res.destroy();
          out.destroy();
          reject(new UpdateRefused("asset-mismatch", `${asset.name} is larger than the signed ${entry.size} bytes`));
          return;
        }
        onProgress?.(n);
      });
      res.pipe(out);
      out.on("finish", () => out.close(() => resolve(n)));
      out.on("error", reject);
      res.on("error", reject);
    });
    // Short is a broken connection, not a forgery: an ordinary error, retried
    // by the same click. Longer was refused above, mid-stream.
    if (bytes !== entry.size) throw new Error(`short download: ${bytes} of the signed ${entry.size} bytes`);
    const got = await sha256File(to);
    if (got !== entry.sha256) throw new UpdateRefused("asset-mismatch", `${asset.name} does not match the signed SHA-256`);
  } catch (err) {
    await fs.rm(to, { force: true }).catch(() => {});
    throw err;
  }
}
