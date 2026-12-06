// Software updates, without a framework — and without a will of their own.
//
// The desktop app learns about a new release the same way a reader would —
// GitHub's releases API — and, when the reader asks for it, applies it the
// same way `writeNote` replaces a note: download beside the current file,
// fsync, rename over, relaunch. One HTTPS request every few hours and one
// atomic rename is the entire mechanism, and that is the argument for not
// shipping electron-updater to do it: the framework would be the largest
// dependency in the desktop app, pulled in to perform a dance this codebase
// already performs on every autosave.
//
// WHAT IT PROMISES, precisely:
//   · NOTHING IS DOWNLOADED OR INSTALLED WITHOUT BEING ASKED. Until 3.15 a
//     newer release was fetched in the background the moment the check found
//     it, and a friend's Windows machine pulled 190 MB it had not asked for
//     ("def shouldn't be the case"). Now a check only LOOKS. A newer release
//     becomes the status bar's "3.x available" pill; clicking it (or the menu
//     item) downloads; "Restart to update" applies. Two clicks, both the
//     reader's — electron/updatePolicy.ts holds the rule and its test.
//   · The check is quiet. No dialog, no dock bounce — the pill, and one toast
//     per version per launch. Checked at launch and every six hours, so an app
//     that is never restarted still hears about releases; the six-hour timer
//     finding the same release again says nothing more.
//   · It can be turned OFF. `updates: "off"` in desktop.json (Settings → This
//     device → Software updates) stops the timer asking at all. The menu's
//     "Check for updates…" still works by hand, because off is about not being
//     interrupted, not about being refused an answer.
//   · ONLY A SIGNED RELEASE IS OFFERED, AND ONLY ITS BYTES ARE INSTALLED.
//     A release carries release-manifest.json (version; per asset its name,
//     size and SHA-256) and its HS1 signature, release-manifest.json.hsig
//     (ML-DSA-65 and Ed25519, both must verify; electron/hs1.ts). The check
//     verifies that signature under the keys compiled into this build
//     (electron/release-keys.ts) before it says "available", refuses a
//     version that is not newer than the running one, and the download is
//     kept only if its size and SHA-256 match the signed manifest. Whoever
//     can edit the GitHub release cannot ship code without the release key.
//     Any failure refuses the update; there is no unsigned fallback. The
//     network half is electron/releaseFetch.ts, tested end to end against a
//     local server in tests/releaseUpdate.test.ts.
//   · The swap is atomic and the old file's mode survives — the same four
//     rules server/vault.ts documents, one directory over. The Windows build
//     runs the release's NSIS installer silently (`/S --force-run`) while the
//     app quits; the installer relaunches it.
//   · A build that is neither (the deb, the pacman package, a dev checkout)
//     cannot replace itself in place, so "update" there opens the release
//     page instead of pretending.
//   · Nothing phones home beyond the releases endpoint of this repo, and the
//     manual "Check for updates…" menu item hits exactly the same code path —
//     it just reports "you are current" out loud where the timer stays silent.

import { app, shell } from "electron";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { RELEASE_PIN_FILE } from "./release-keys.ts";
import { downloadVerifiedAsset, findSignedRelease, verifyStagedFile, type NetOpts, type VerifiedRelease } from "./releaseFetch.ts";
import { releasePins, UpdateRefused, type ManifestAsset } from "./releaseManifest.ts";
import { loadPrefs, savePrefs } from "./store.ts";
import { decideUpdate, tellRefusal, type RefusalMemory, type UpdatesPref } from "./updatePolicy.ts";

const REPO = "ZahakJ/astrolabe";
/** The repository's name before the rename. GitHub redirects the old name,
 *  but `node:https` follows no redirects, so the check asks the new name
 *  first and the old one when that fails — which is also the order that
 *  keeps a build shipped before the repo was renamed updating. */
const LEGACY_REPO = "ZahakJ/vellum";
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const LEGACY_API_LATEST = `https://api.github.com/repos/${LEGACY_REPO}/releases/latest`;
/** Six hours: fast enough that "still on yesterday's build" is a short-lived
 *  state, slow enough that GitHub never sees this app as traffic. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface UpdateState {
  /** "current" | "available" | "downloading" | "ready" | "failed" */
  phase: string;
  version: string;
  /** While downloading: bytes on disk so far, and the asset's size when the
   *  release named one — the status bar draws a bar from the two. */
  received?: number;
  total?: number;
  /** With "available": whether this build can take the release itself (an
   *  AppImage, a Windows install) — the pill offers "Download" — or only open
   *  the release page (a deb, a pacman package, a dev checkout). */
  installable?: boolean;
  /** With "failed": why, when the answer was a refusal rather than a network
   *  failure. "unverified": the newest release is not signed by a key this
   *  build trusts (or is not newer than it); "mismatch": the download did not
   *  match the signed manifest and was deleted. Absent: could not connect. */
  reason?: "unverified" | "mismatch";
}

type Listener = (state: UpdateState) => void;
let listener: Listener = () => {};
export function onUpdateState(fn: Listener): void {
  listener = fn;
}
function notify(state: UpdateState): void {
  lastState = state;
  listener(state);
}

let timer: NodeJS.Timeout | null = null;
let busy = false;
/** The downloaded, verified AppImage waiting for a relaunch, if any. */
let staged: { file: string; version: string; entry: ManifestAsset } | null = null;
/** The newer, VERIFIED release the last check found — what "Download"
 *  fetches — so the click does not have to ask GitHub again for something it
 *  was just told, and acts on the manifest that was verified, not a re-read. */
let found: VerifiedRelease | null = null;
/** The version this launch has already said "available" about. The timer
 *  finding it again every six hours is not news, and a reminder that repeats
 *  is the "annoying reminder" the preference exists to switch off. */
let reminded: string | null = null;
/** Refused releases this launch has already spoken about (updatePolicy.ts
 *  tellRefusal: the timer says a refusal once per tag; `unsigned` waits a
 *  tick for a release whose assets are still uploading). */
const refusals: RefusalMemory = { told: new Set(), unsignedSeen: new Set() };
/** What the renderer last heard, so a window opened later can draw the pill
 *  without a fresh check and without a second toast (main.ts hands it over
 *  in `hello`). */
let lastState: UpdateState | null = null;

export function currentUpdateState(): UpdateState | null {
  return lastState;
}

/** The reader's preference, read from desktop.json each time so a change
 *  made in the settings panel reaches the next tick without a restart. */
export function updatesPref(): UpdatesPref {
  return loadPrefs().updates;
}

/** Store the preference. Switching it ON runs one quiet check straight away:
 *  "tell me about updates" should not mean "in up to six hours". */
export function setUpdatesPref(pref: UpdatesPref): void {
  const prefs = loadPrefs();
  if (prefs.updates === pref) return;
  savePrefs({ ...prefs, updates: pref });
  if (pref === "notify") void checkForUpdates(false);
}

function netOpts(): NetOpts {
  return { userAgent: `astrolabe-desktop/${app.getVersion()}` };
}

/** The path of the running AppImage, or null when this build cannot replace
 *  itself (deb, pacman, a dev checkout). AppImage's own runtime sets this. */
function selfPath(): string | null {
  const p = process.env.APPIMAGE;
  return typeof p === "string" && p !== "" ? p : null;
}

/** How this build can take a release: as an AppImage swapped in place, as a
 *  Windows install re-run silently, or not at all. */
type InstallKind = "appimage" | "windows" | null;
function installKind(): InstallKind {
  if (selfPath() !== null) return "appimage";
  if (process.platform === "win32" && app.isPackaged) return "windows";
  return null;
}

/** Look, and only look.
 *
 *  Asks the releases endpoint and, when a newer release exists, says so —
 *  once per version per launch from the timer, every time from the menu. It
 *  never fetches an asset: `decideUpdate` answers `download: false` for every
 *  situation, and the byte-moving half lives in `downloadUpdate`, which only a
 *  click reaches. */
export async function checkForUpdates(manual = false): Promise<void> {
  if (busy) return;
  const current = app.getVersion();
  const pref = updatesPref();
  if (!decideUpdate({ pref, manual, current, latest: null, reminded }).check) return;
  busy = true;
  try {
    if (staged !== null) {
      // Already downloaded and waiting; the only news is the reminder.
      notify({ phase: "ready", version: staged.version });
      return;
    }
    // Verified here, before anything is offered: a release whose manifest is
    // not signed by a pinned key is never "available", so no click can fetch
    // it (electron/releaseFetch.ts has the order of the checks).
    const result = await findSignedRelease([API_LATEST, LEGACY_API_LATEST], current, releasePins(RELEASE_PIN_FILE), netOpts());
    if (result.status === "current") {
      // The timer stays silent about good news; the MENU says it out loud,
      // because a person who asked deserves an answer either way.
      if (manual) notify({ phase: "current", version: current });
      return;
    }
    const version = result.release.tag;
    const decision = decideUpdate({ pref, manual, current, latest: version, reminded });
    found = result.release;
    if (!decision.remind) return;
    reminded = version;
    notify({ phase: "available", version, installable: assetFor(found) !== null });
  } catch (err) {
    console.error("astrolabe: update check failed", err);
    // A refusal is said only to a person who asked, like any failed check;
    // the timer stays quiet and tries again in six hours.
    // A network failure is answered only to a person who asked; a refused
    // release also by the timer, once per tag (G3 ruling Q2).
    if (err instanceof UpdateRefused) {
      if (tellRefusal({ reason: err.reason, tag: err.tag ?? "", manual }, refusals)) {
        notify({ phase: "failed", version: current, reason: "unverified" });
      }
    } else if (manual) notify({ phase: "failed", version: current });
  } finally {
    busy = false;
  }
}

/** The release asset this build can install, or null when the build cannot
 *  replace itself or the release carries nothing for it. */
function assetFor(release: VerifiedRelease): ManifestAsset | null {
  const kind = installKind();
  if (kind === null) return null;
  // Chosen from the SIGNED manifest, and only if the release also offers a
  // download for that exact name.
  for (const a of release.manifest.assets) {
    if (!release.urls.has(a.name)) continue;
    if (kind === "appimage" ? a.name.endsWith(".AppImage") : /\.exe$/i.test(a.name)) return a;
  }
  return null;
}

/** Fetch the release the last check found — the reader's first click.
 *
 *  Checked against the signed manifest before it is called ready: never more
 *  bytes than it states, exactly that many, and its SHA-256. A build that cannot replace itself (or a release
 *  with no asset for it) opens the release page instead, which is the answer
 *  the pill's own label already gave. */
export async function downloadUpdate(): Promise<void> {
  if (busy) return;
  if (staged !== null) {
    notify({ phase: "ready", version: staged.version });
    return;
  }
  const kind = installKind();
  const asset = found === null ? null : assetFor(found);
  if (found === null || kind === null || asset === null) {
    void shell.openExternal(RELEASES_PAGE);
    return;
  }
  const release = found;
  // The tag, as the pill has always shown it; findSignedRelease refused the
  // release unless the tag names the signed manifest's version.
  const tag = release.tag;
  busy = true;
  let reason: UpdateState["reason"];
  try {
    const total = asset.size;
    notify({ phase: "downloading", version: tag, received: 0, total });
    // Progress every 200 ms, not every chunk: the renderer redraws a bar per
    // message and a 190 MB download is tens of thousands of chunks.
    let lastTick = 0;
    const progress = (received: number): void => {
      const now = Date.now();
      if (now - lastTick < 200) return;
      lastTick = now;
      notify({ phase: "downloading", version: tag, received, total });
    };
    const self = selfPath();
    // An AppImage stages beside the target, dot-prefixed — the same
    // siblings-only rule the vault's atomic write follows, because /tmp may be
    // another filesystem and a cross-device rename is not a rename. The
    // Windows installer is its own file and runs from wherever it lands, so it
    // stages under the app's own data directory.
    const tmp =
      kind === "appimage" && self !== null
        ? path.join(path.dirname(self), `.${path.basename(self)}.${tag}.part`)
        : path.join(app.getPath("userData"), "updates", asset.name);
    try {
      await fs.mkdir(path.dirname(tmp), { recursive: true });
      // Size and SHA-256 against the signed manifest; a mismatch deletes
      // the file and throws, so the wrong bytes never become the app.
      await downloadVerifiedAsset(release, asset, tmp, netOpts(), progress);
      notify({ phase: "downloading", version: tag, received: total, total });
      if (kind === "appimage" && self !== null) {
        const mode = (await fs.stat(self)).mode & 0o777;
        await fs.chmod(tmp, mode || 0o755);
      }
      staged = { file: tmp, version: tag, entry: asset };
      notify({ phase: "ready", version: tag });
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  } catch (err) {
    console.error("astrolabe: update download failed", err);
    if (err instanceof UpdateRefused) reason = "mismatch";
    // A download the reader asked for is always answered, unlike the timer's
    // check — and the release stays `found`, so the pill's next click can try
    // again rather than waiting for the next tick to rediscover it. The
    // window that heard "failed" keeps its pill on "available" for the same
    // reason (client/desktop); what a LATER window is handed in `hello` has
    // to agree, so the remembered state is the offer, not the stumble.
    notify({ phase: "failed", version: tag, ...(reason ? { reason } : {}) });
    lastState = { phase: "available", version: tag, installable: true };
  } finally {
    busy = false;
  }
}

/** Swap the staged AppImage over the running one and relaunch. The running
 *  process keeps executing from its open file handle — Linux is fine with the
 *  name moving underneath it — so the rename is safe at any moment. */
export async function applyStagedUpdate(): Promise<void> {
  const kind = installKind();
  if (staged === null || kind === null) {
    void shell.openExternal(RELEASES_PAGE);
    return;
  }
  // The file may have waited days since its download: check it again, by
  // path, immediately before it is renamed over the app or run (G3 F3).
  const ready = staged;
  staged = null;
  try {
    await verifyStagedFile(ready.file, ready.entry);
  } catch (err) {
    console.error("astrolabe: staged update refused", err);
    notify({ phase: "failed", version: ready.version, reason: "mismatch" });
    lastState = { phase: "available", version: ready.version, installable: true };
    return;
  }
  staged = ready;
  if (kind === "windows") {
    // The installer runs on its own, silently, and relaunches the app when it
    // is done (`--force-run`); this process only has to get out of its way.
    const child = spawn(staged.file, ["/S", "--force-run", "--updated"], { detached: true, stdio: "ignore" });
    child.unref();
    staged = null;
    app.quit();
    return;
  }
  const self = selfPath();
  if (self === null) {
    void shell.openExternal(RELEASES_PAGE);
    return;
  }
  await fs.rename(staged.file, self);
  staged = null;
  relaunchAppImage(self);
  app.quit();
}

/** Start the AppImage again once this process is gone.
 *
 *  NOT `app.relaunch()`. Electron's relauncher is a helper run from the
 *  MOUNTED image, and the AppImage runtime unmounts that the moment the
 *  process exits; the instance it then started died with "fusermount: mount
 *  failed: Operation not permitted", which the owner met as "when I clicked
 *  restart it didn't restart on its own, I had to open the app again". A
 *  detached shell — its own session, nothing of ours left in its hands —
 *  waits for this pid to disappear and execs the file, with an environment
 *  scrubbed of the old mount and of the runtime's own variables, so the new
 *  runtime sets them for itself. */
function relaunchAppImage(self: string): void {
  const mount = path.dirname(process.execPath);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (["APPIMAGE", "APPDIR", "ARGV0", "OWD", "ELECTRON_RUN_AS_NODE"].includes(key)) continue;
    if (value.includes(mount)) continue;
    env[key] = value;
  }
  const child = spawn(
    "/bin/sh",
    ["-c", 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec "$0"', self, String(process.pid)],
    { detached: true, stdio: "ignore", env, cwd: app.getPath("home") },
  );
  child.unref();
}

/** The desktop boot gate's hook (ASTROLABE_SELFTEST=relaunch): relaunch this
 *  AppImage exactly as an applied update would, so the mechanism is tested
 *  on a real file rather than believed. A no-op on any other install. */
export function relaunchForSelfTest(): boolean {
  const self = selfPath();
  if (self === null) return false;
  relaunchAppImage(self);
  app.quit();
  return true;
}

export function openReleasePage(): void {
  void shell.openExternal(RELEASES_PAGE);
}

/** Start the six-hour timer. The timer always runs; whether a tick ASKS is
 *  the preference's decision, read afresh each time (`checkForUpdates`), so
 *  turning updates off and on again needs no restart. */
export function installUpdater(): void {
  if (timer !== null) return;
  void checkForUpdates(false);
  timer = setInterval(() => void checkForUpdates(false), CHECK_EVERY_MS);
  timer.unref?.();
}
