// The renderer's side of the desktop app: everything the native chrome asks
// the page to do, and the two things the page asks the native chrome for.
//
// ── HOW A MENU ITEM RUNS A VERB ────────────────────────────────────────────
//
// The native menu does not synthesize keystrokes and it does not reimplement
// anything: it sends a command NAME, and this file calls the same store action
// the keyboard calls. That is already the pattern in this codebase — the
// shortcut sheet's rows are `run: () => useStore.getState().toggleVim()` for
// exactly the same reason — and it is the only arrangement in which the menu
// and the keymap cannot drift into two behaviours with one label.
//
// It also means this file imports the store rather than being wired into it.
// Nothing in `client/state.ts`, `client/App.tsx` or `client/components/` knows
// the desktop exists; the desktop knows about them. That direction is the whole
// reason this stage is additive: delete `client/desktop/` and the web app is
// exactly what it was.
//
// ── AND WHY IT IS BEHIND A DYNAMIC IMPORT ──────────────────────────────────
//
// `client/main.tsx` reaches this module through `import()`, gated on the
// Electron user-agent test, so rollup gives it its own chunk and a browser
// never fetches a byte of it. `npm run check-bundle` measures the entry against
// a budget with ~8 kB of headroom; a desktop feature must not spend it.

import { openDailyNote } from "../daily.ts";
import { promptNewNote } from "../prompts.ts";
import { applyUrl } from "../router.ts";
import { useStore } from "../state.ts";
import { GRAPH_TAB, paneAt, surfaceOf } from "../workspace.ts";
import { choiceGroup, counterpartChoice } from "../themes.ts";
import { t, tf } from "../i18n.ts";
import { toast } from "../toast.ts";
import { actionToast } from "../undoToast.ts";
import { setSpellcheckAvailable } from "../../shared/script.ts";
import { desktop, IS_DESKTOP, type DesktopBridge, type DesktopUpdateState } from "./bridge.ts";
import { closeFindBar, openFindBar, showFindResult } from "./findBar.ts";
import { openSpellMenu } from "./spellMenu.ts";
import { setSystemVoiceName } from "../speech/deviceVoices.ts";

/** THE SHELL OWNS Ctrl/Cmd + = − 0 — EXCEPT OVER A BOOK.
 *
 *  The View menu draws these chords but does not claim them
 *  (`registerAccelerator: false`, electron/menu.ts), so the keystroke reaches
 *  the page, and the page decides. A book reader that is on screen has already
 *  claimed them for the PAGE it is showing — a reader who reaches for the zoom
 *  keys over a book means the book — and its own handler runs on the way up,
 *  so this one stands aside. Everywhere else the app zooms, and says so.
 *
 *  Capture phase at the window, like the shell's other reflex keys: nothing
 *  downstream may swallow a chord the browser would otherwise have taken. */
function installZoomKeys(bridge: DesktopBridge): void {
  if (!bridge.zoomSet) return;
  window.addEventListener(
    "keydown",
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const direction = e.key === "=" || e.key === "+" ? 1 : e.key === "-" || e.key === "_" ? -1 : e.key === "0" ? 0 : null;
      if (direction === null) return;
      const store = useStore.getState();
      const pane = paneAt(store.workspace, store.workspace.focus);
      if (pane !== null && surfaceOf(pane) === "book") return;
      e.preventDefault();
      void bridge.zoomSet?.(direction);
    },
    true,
  );
}

/** Save has no exported door — it lives in the editor's own keymap — so it is
 *  the one verb delivered as the keystroke it already is, aimed at whatever has
 *  focus. Everything else calls a function. */
function pressSave(): void {
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : window;
  const mac = navigator.platform.toLowerCase().includes("mac");
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function runCommand(command: string): void {
  const store = useStore.getState();
  switch (command) {
    case "new-note":
      if (store.admin) void promptNewNote("");
      return;
    case "daily-note":
      if (store.admin) void openDailyNote();
      return;
    case "save":
      pressSave();
      return;
    case "palette":
      store.setPaletteOpen(true);
      return;
    case "search":
      // The same event App.tsx's Ctrl/Cmd+K raises — the sidebar's search box
      // owns the focus dance, and there is no second copy of it here.
      window.dispatchEvent(new Event("astrolabe:quicksearch"));
      return;
    case "shortcuts":
      store.setShortcutsOpen(true);
      return;
    case "reading-view":
      if (!store.admin) return;
      store.toggleReading();
      if (store.graphOpen()) store.closeTab(GRAPH_TAB);
      return;
    case "graph":
      store.toggleGraph();
      return;
    case "zen":
      store.setZen(!store.zen);
      return;
    case "publish":
      if (store.admin && store.openPath) void store.togglePublish(store.openPath);
      return;
    case "sidebar":
      store.toggleSidebar();
      return;
    case "panel":
      store.setPanelCollapsed(!store.panelCollapsed);
      return;
    case "find-open":
      openFindBar();
      return;
    case "print":
      // Same door the palette row and Ctrl/Cmd+Alt+P use, and dynamic for the
      // same reason: client/print.ts carries the markdown renderer, and this
      // module is small on purpose.
      void import("../print.ts").then((mod) => mod.printNote());
      return;
    case "reference-window":
      void desktop()?.openReference(location.pathname + location.search);
      return;
  }
}

/**
 * OS DARK MODE, FOLLOWED.
 *
 * The web app has no answer to this: `prefers-color-scheme` is not wired to the
 * theme anywhere in `client/`, because a self-hosted vault's theme is a
 * decision its owner made and stored, not a property of the machine it is being
 * read on. On the DESKTOP the machine is the reader's, they set its appearance
 * on a schedule, and every other application on it obeys.
 *
 * So the flip moves to the COUNTERPART of whatever the reader currently has —
 * `counterpartChoice` is the same function the ☾/☀ button uses, so a custom
 * theme lands on its base's curated opposite rather than on a random room. A
 * theme the reader picks by hand stays picked; the next time the OS turns over,
 * it turns over with it. That is what a Mac app does, and it is the behaviour
 * that does not need explaining.
 */
function followOsTheme(dark: boolean): void {
  const store = useStore.getState();
  const want = dark ? "dark" : "light";
  if (choiceGroup(store.theme) === want) return;
  store.setTheme(counterpartChoice(store.theme));
}

/**
 * DRAG A NOTE OUT AS A REAL FILE.
 *
 * The tree already makes its rows draggable and puts the note's path on the
 * drag (`client/components/Sidebar.tsx`), which is what the in-app move uses.
 * A capture-phase listener on the document reads the same `data-tree-path` the
 * row already carries and, in the desktop only, hands the drag to the OS
 * instead: the payload becomes the FILE, so dropping it in Mail attaches it and
 * dropping it in a folder copies it.
 *
 * Delegated rather than wired into the row, deliberately — the desktop must not
 * need an edit inside a component to add a capability the component does not
 * know about. `startDrag` takes the gesture over, so the in-app drop targets
 * stop seeing it; that is the trade, and it is the right way round, because
 * moving a note between folders has a menu and a keyboard route while dragging
 * one to the Finder has neither.
 */
function installDragOut(): void {
  document.addEventListener(
    "dragstart",
    (event) => {
      const bridge = desktop();
      if (!bridge || !(event.target instanceof HTMLElement)) return;
      // Only with a modifier: a bare drag is still the tree's own move. Alt is
      // the "copy elsewhere" modifier on every platform's file manager.
      if (!event.altKey) return;
      const row = event.target.closest<HTMLElement>("[data-tree-path]");
      const rel = row?.dataset.treePath;
      if (!rel) return;
      event.preventDefault();
      void bridge.dragNote(rel);
    },
    true,
  );
}

let mounted = false;

/** Wire the renderer to the desktop. Safe to call in a browser: it returns
 *  immediately, which is what lets `client/main.tsx` keep its gate to one line
 *  and lets this module be the only thing that knows the answer. */
export async function mountDesktop(): Promise<void> {
  const bridge = desktop();
  if (!IS_DESKTOP || !bridge || mounted) return;
  mounted = true;

  bridge.onCommand(runCommand);
  bridge.onSpellMenu(openSpellMenu);
  bridge.onFindResult(showFindResult);
  bridge.onOsTheme(followOsTheme);
  // THE ZOOM, SAID OUT LOUD. Main applies the vault's remembered factor on
  // every load and reports it here; the status bar draws a chip whenever it is
  // not 100%, and the chip is the way back.
  bridge.onZoom?.((factor) => useStore.getState().setDesktopZoom(factor));
  installZoomKeys(bridge);
  // Updates, said in the app's own voice. Never a dialog: a release is good
  // news arriving at a random moment, and good news does not get to interrupt
  // a sentence. And never on the app's own initiative: "available" offers
  // the download, "ready" offers the restart, and each is a click the reader
  // makes (electron/updatePolicy.ts). The timer's "you are current" is not
  // shown at all — only the menu's explicit ask answers out loud — and the
  // desktop sends "available" once per version per launch, so the toast is
  // the reminder, not a nag.
  bridge.onUpdateState((payload) => {
    const state = payload as DesktopUpdateState;
    const version = state.version ?? "";
    const before = useStore.getState().desktopUpdate?.phase;
    // The status bar's chip follows every phase ("3.x available", a bar while
    // downloading, "Restart to update" once staged); the toasts below stay
    // for the moments that deserve a sentence. Progress ticks are chip-only.
    // A download that broke off is not the end of the offer. The desktop
    // says "failed" and keeps the release it found; the chip keeps saying
    // "3.x available" so the way back is the same click as the way in,
    // rather than the build number and a title about a check that never
    // failed (which is what the plain "failed" phase would draw).
    const brokenDownload = state.phase === "failed" && before === "downloading";
    if (brokenDownload) {
      useStore.setState({ desktopUpdate: { phase: "available", version, installable: true } });
    } else if (typeof state.phase === "string") {
      useStore.setState({
        desktopUpdate: { phase: state.phase, version, received: state.received, total: state.total, installable: state.installable },
      });
    }
    if (state.phase === "downloading" && (state.received ?? 0) > 0) return;
    switch (state.phase) {
      case "ready":
        actionToast(tf("updateReady", { version }), t("updateRestart"), () => {
          void bridge.updateApply();
        });
        break;
      case "available":
        // A build a package manager owns cannot swap itself; there the button
        // opens the release page instead of pretending to download.
        if (state.installable === true && bridge.updateDownload) {
          actionToast(tf("updateAvailable", { version }), tf("updateDownload", { version }), () => {
            void bridge.updateDownload?.();
          });
        } else {
          actionToast(tf("updateAvailable", { version }), t("updateView"), () => {
            void bridge.updateApply();
          });
        }
        break;
      case "downloading":
        toast(tf("updateDownloading", { version }));
        break;
      case "current":
        toast(t("updateCurrent"));
        break;
      case "failed":
        // The same phase answers a check that could not reach GitHub and a
        // download that broke off; the phase before it says which, and the
        // download's sentence names the way back (the chip, still offering).
        // A refusal says so: an unsigned release or bytes that do not match
        // the signed manifest are not "try again later" (electron/update.ts).
        if (state.reason === "mismatch") toast(t("updateMismatch"), "error");
        else if (state.reason === "unverified") toast(t("updateUnverified"), "error");
        else if (brokenDownload) toast(tf("updateDownloadFailed", { version }), "error");
        else toast(t("updateFailed"), "error");
        break;
    }
  });
  bridge.onNavigate((route) => {
    if (!route.startsWith("/")) return;
    history.pushState(null, "", route);
    applyUrl();
  });

  installDragOut();
  window.addEventListener("beforeunload", closeFindBar);

  // The native menu follows the READER's chrome language, told once now and
  // again on every change — from a store subscription rather than the setter,
  // so a language switched from the palette, the settings panel or another
  // window's broadcast all reach the menu without knowing it exists.
  void bridge.chromeLang(useStore.getState().language);
  useStore.subscribe((s, prev) => {
    if (s.language !== prev.language) void bridge.chromeLang(s.language);
  });

  const hello = await bridge.hello();
  // A vault the desktop signed itself into cannot be signed out of by hand:
  // the password is a launch-time secret nobody could type back. So the
  // status bar hides "Sign out", and a session that lapses anyway is
  // restored by main (state.ts::loadMe). The owner met the other version of
  // this: "cannot sign in with my password" on the desktop app, against a
  // modal that was asking for a credential no human has ever seen.
  // The reader's own app icon stands in for the site's logo wherever the
  // site has none — the empty state, above all (reported: "on all versions
  // and in all states the logo on that page is the same app logo the user
  // customized").
  if (typeof hello.brandIconDataUrl === "string") useStore.setState({ desktopBrandIcon: hello.brandIconDataUrl });
  // A window opened after the check already happened draws the pill from
  // what the desktop last said — the store only, no toast: the reminder was
  // given once, to the window that was open, and a second window is not a
  // second reader.
  const said = hello.update;
  if (said && (said.phase === "available" || said.phase === "ready") && useStore.getState().desktopUpdate === null) {
    useStore.setState({ desktopUpdate: { phase: said.phase, version: said.version, installable: said.installable } });
  }
  if (hello.ownsSession === true) {
    useStore.setState({ desktopOwnsSession: true });
    if (!useStore.getState().admin) void useStore.getState().loadMe();
  }
  // Tell the editor which languages a DICTIONARY actually exists for, so the
  // per-line `lang` invites the checker only where checking can be right —
  // "*" is macOS, whose system checker reads the attribute itself.
  setSpellcheckAvailable(hello.spellLanguages ?? [], hello.spellcheck !== false);
  // The voice the reader chose in Windows (a page cannot see it): the device
  // voice that stands in for its language is that one (docs/read-aloud.md).
  setSystemVoiceName(hello.systemVoice ?? null);
  // A deep link or a double-clicked `.md` that arrived before this document
  // existed. The main process holds exactly one, and hands it over here rather
  // than sending it into a window that has no listener yet.
  if (hello.pendingRoute) {
    history.replaceState(null, "", hello.pendingRoute);
    applyUrl(true);
  }
}
