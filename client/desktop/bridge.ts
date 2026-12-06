// The renderer's half of the desktop bridge: the shape of `window.astrolabeDesktop`
// and the one question worth asking before touching it.
//
// This file has NO import from "electron" and never will — `npm run
// check-desktop` asserts that about every file under `client/` and `server/`,
// because the moment one of them does, the web build stops building and the
// desktop app has quietly become the product rather than a wrapper around it.
// Everything here is plain data over the preload bridge (electron/preload.ts).

export interface SpellMenuPayload {
  word: string;
  suggestions: string[];
  x: number;
  y: number;
}

export interface FindResult {
  matches: number;
  active: number;
}

export interface DesktopHello {
  platform: string;
  vault: string;
  vaultName: string;
  pendingRoute: string | null;
  spellcheck: boolean;
  spellLanguages: string[];
  /** The desktop minted this vault's password itself: "Sign out" is hidden
   *  and a lost session is restored through `sessionRestore`. Absent on a
   *  desktop build older than 3.4.2. */
  ownsSession?: boolean;
  /** The reader's own app icon, as a data URL. Absent before 3.6.0. */
  brandIconDataUrl?: string | null;
  /** What the updater last said, so a window opened after the check draws
   *  the "available" pill without a second toast. Absent before 3.15.0. */
  update?: DesktopUpdateState | null;
  /** The voice chosen in Windows' Settings → Speech, by name; null elsewhere.
   *  Absent before 3.35. */
  systemVoice?: string | null;
}

/** One message from the updater (electron/update.ts `UpdateState`). */
export interface DesktopUpdateState {
  phase: string;
  version: string;
  received?: number;
  total?: number;
  /** With "available": this build can download and install the release
   *  itself; false means the pill can only open the release page. */
  installable?: boolean;
  /** With "failed": a refusal rather than a network failure. "unverified":
   *  the release is not signed by a key this build trusts; "mismatch": the
   *  download did not match the signed manifest and was deleted. */
  reason?: "unverified" | "mismatch";
}

/** The one preference about updates: check and say, or stay quiet. */
export type DesktopUpdatesPref = "notify" | "off";

/** The desktop's own name and icon, as electron/brand.ts reports them. */
export interface DesktopBrand {
  name: string;
  custom: boolean;
  iconDataUrl: string | null;
  launcher: "desktop-entry" | "start-menu" | "none";
}

export interface DesktopBridge {
  hello(): Promise<DesktopHello>;
  onCommand(cb: (command: string) => void): void;
  onSpellMenu(cb: (payload: SpellMenuPayload) => void): void;
  onFindResult(cb: (payload: FindResult) => void): void;
  onNavigate(cb: (route: string) => void): void;
  onOsTheme(cb: (dark: boolean) => void): void;
  /** This window's zoom factor, whenever it changes. Absent before 3.18.1. */
  onZoom?(cb: (factor: number) => void): void;
  /** Zoom the app: +1 a step in, -1 a step out, 0 back to actual size.
   *  Absent before 3.18.1, where the View menu's own accelerators did it and
   *  the factor lived in Chromium's per-host memory. */
  zoomSet?(direction: -1 | 0 | 1): Promise<void>;
  spellReplace(text: string): Promise<void>;
  spellAdd(word: string): Promise<void>;
  updateApply(): Promise<void>;
  chromeLang(lang: string): Promise<void>;
  onUpdateState(cb: (payload: unknown) => void): void;
  findInPage(query: string, forward: boolean, again: boolean): Promise<void>;
  findStop(): Promise<void>;
  dragNote(rel: string): Promise<void>;
  openReference(route: string): Promise<void>;
  /** Absent on a desktop build older than 3.4.2. */
  sessionRestore?(): Promise<boolean>;
  /** Absent on a desktop build older than 3.5.0. */
  updateCheck?(): Promise<void>;
  /** Fetch the release the last check found — the reader's first click, and
   *  the only path that downloads anything. Absent before 3.15.0, when the
   *  check itself downloaded. */
  updateDownload?(): Promise<void>;
  /** The updates preference, kept in the desktop's own desktop.json. Absent
   *  before 3.15.0. */
  updatesPrefGet?(): Promise<DesktopUpdatesPref>;
  updatesPrefSet?(pref: DesktopUpdatesPref): Promise<DesktopUpdatesPref>;
  /** The reader's own name and icon for the app. Absent before 3.6.0. */
  brandGet?(): Promise<DesktopBrand>;
  brandSet?(name: string): Promise<DesktopBrand>;
  brandPickIcon?(): Promise<DesktopBrand>;
  brandInstall?(): Promise<{ ok: boolean; where: string; note: "png-icon-skipped" | null }>;
  brandClear?(): Promise<DesktopBrand>;
  /** The system's folder picker: the folder chosen, or null (Your own
   *  voices' Browse…). Absent before 3.36.0. */
  pickFolder?(): Promise<string | null>;
}

declare global {
  interface Window {
    astrolabeDesktop?: DesktopBridge;
  }
}

/** Are we inside the desktop app?
 *
 *  Same test `client/components/ShortcutsHelp.tsx` already uses, and for the
 *  same reason it gives there: Electron stamps `Electron/<version>` into the
 *  user-agent and nothing else does, so the answer is false in every browser
 *  without anyone having to remember to set a build flag. Two spellings of
 *  "is this the desktop" would be one spelling too many. */
export const IS_DESKTOP =
  typeof navigator !== "undefined" && /\bElectron\//.test(navigator.userAgent);

/** The bridge, or null.
 *
 *  Null is a REAL state, not a defensive shrug: `IS_DESKTOP` can be true while
 *  the bridge is absent — an older desktop build loading a newer client, or a
 *  preload that failed to compile. Every caller here handles it by doing
 *  nothing at all, which leaves the browser's own behaviour in place. */
export function desktop(): DesktopBridge | null {
  return (typeof window !== "undefined" && window.astrolabeDesktop) || null;
}
