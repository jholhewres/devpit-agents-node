import "./quiet.ts";
import { join } from "node:path";
import { BrowserWindow, Tray, Utils } from "electrobun/main";
import { fixedLibraries } from "../../../packages/core/src/env.ts";
import {
  external,
  hasTray,
  IN_TRAY,
  notify,
  onlyOne,
  startAtLogin,
  startsAtLogin,
} from "./desktop.ts";
import { HeldNode } from "./held.ts";
import { type Action, type Hold, menuOf } from "./menu.ts";
import { LocalNode, type Page, type Status } from "./node.ts";
import { wordsFor } from "./words.ts";

const WEB = "https://agents.devpit.app/";
const RESOURCES = join(import.meta.dir, "..");
/** What the window shows until the page is there. */
const BLANK = "<!doctype html><style>html{background:#0b0b0d}</style>";
const env = fixedLibraries(process.env);
const words = wordsFor(env);
const node = new LocalNode(env);
const tell = async (title: string, body: string) => {
  if (!(await notify(env, title, body))) Utils.showNotification({ title, body });
};

let window: BrowserWindow | undefined;
let page: Page | undefined;
let opening = false;
let status: Status | undefined;
let tray: Tray | undefined;
let watching = false;
/** The app runs the node itself, and has the service it took the place of to go back to. */
let holds: { back: boolean } | undefined;
/** One thing is done to the node at a time: the rest is not taken meanwhile. */
let busy = false;
/** What the person was told that agents wait for. */
let lastAsked = 0;
/** Sessions the node had when it last said. */
let lastOpen = 0;
let leaving = false;

const held = new HeldNode({
  spawn: () => node.spawn(),
  changed: () => void refresh(),
  ended: () => quit(),
  // What moves it tells itself, and undoes it.
  failing: () => {
    // Not a box: while one is open the app does nothing else, and would not try again.
    if (!busy) void tell(words.failing, node.log);
  },
});

const failed = async (why: string): Promise<void> =>
  void (await ask({
    type: "error",
    title: "devpit Agents",
    message: words.failed,
    detail: why,
  }));

/** Asks over the window, which it opens if there is none: alone, it would come up unseen. */
async function ask(
  options: Parameters<typeof Utils.showMessageBox>[0],
): ReturnType<typeof Utils.showMessageBox> {
  if (window) window.activate();
  else await show();
  return Utils.showMessageBox(options);
}

async function refresh(): Promise<void> {
  status = node.binary() ? await node.status() : undefined;
  if (status?.running) lastOpen = status.sessions ?? 0;
  else if (status?.paired === false && !status.unreadable) lastOpen = 0;
  if (!watching) watching = node.watch(() => void refresh());
  tray?.setImage(join(RESOURCES, "assets", status?.connected ? "tray-on.png" : "tray-off.png"));
  const hold: Hold | undefined = holds && {
    on: held.on,
    finishing: held.finishing,
    autostart: startsAtLogin(env),
    back: holds.back,
  };
  tray?.setMenu(menuOf(status, words, hold, busy));
  const asked = status?.asked ?? 0;
  if (asked > lastAsked) void tell(words.asked, words.askedTell);
  lastAsked = asked;
  const { update } = status ?? {};
  // One it installs by itself in a moment is not worth a notice.
  if (update && !update.failed && !(update.auto && status?.idle) && node.toTell(update.version))
    void tell(words.newVersion(update.version), words.newTell);
  if (tray && !holds && !busy && status?.autostart !== undefined)
    startAtLogin(env, status.autostart);
}

async function alone(work: () => Promise<unknown>): Promise<void> {
  if (busy || leaving) return;
  busy = true;
  try {
    await refresh();
    await work();
  } catch (error) {
    await failed((error as Error).message);
  } finally {
    busy = false;
    if (!leaving) await refresh();
  }
}

/**
 * Has the app run the node, unless a service or a terminal does. Nothing is
 * taken from a service unasked.
 */
async function hold(): Promise<void> {
  if (holds || !node.binary()) return;
  // Unreadable, it is not known how the node is to run.
  let how = await node.held();
  await refresh();
  if (status?.autostart !== undefined || status?.system || (status?.running && !how)) return;
  if (!status?.app) {
    if (await install()) await refresh();
    if (!status?.app) return void (await failed(words.old));
  }
  if (!how) {
    await node.take();
    how = await node.held();
    startAtLogin(env, true);
  }
  holds = { back: how?.service !== undefined };
  held.start();
}

/** The installer of the node's own releases, which checks what it downloads. */
async function install(): Promise<boolean> {
  const { response } = await ask({
    type: "question",
    title: "devpit Agents",
    message: words.installAsk,
    detail: words.installTell,
    buttons: [words.install, words.cancel],
    cancelId: 1,
  });
  if (response !== 0) return false;
  const ran = Bun.spawn(["sh", join(RESOURCES, "node.sh"), "--no-service"], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const err = await new Response(ran.stderr).text();
  if ((await ran.exited) === 0) return true;
  await failed(err.trim().slice(-600));
  return false;
}

async function show(small = false): Promise<void> {
  if (window) return window.activate();
  if (opening) return;
  opening = true;
  try {
    // First, so that what is asked is asked over it and not in a corner of the screen.
    const shown = new BrowserWindow({
      title: "devpit Agents",
      html: BLANK,
      frame: { width: 900, height: 760 },
      sandbox: true,
      navigationRules: JSON.stringify(["^*", "about:*", "views://internal/*"]),
    });
    window = shown;
    if (small) shown.minimize();
    let mine: Page | undefined;
    shown.on("close", () => {
      mine?.close();
      page = window = undefined;
      void closed();
    });
    if (!node.binary() && !(await install())) return shown.close();
    // The page does not wait for the node to be up.
    void alone(hold);
    // Opened by itself, so the page's own try right after is the same one.
    let last = { link: "", at: 0 };
    const browse = (detail: unknown) => {
      const link = external(detail);
      if (!link || (link === last.link && Date.now() - last.at < 2000)) return;
      last = { link, at: Date.now() };
      Utils.openExternal(link);
    };
    const load = async () => {
      const opened = await node.openPage(browse, startFromPage, () => {
        // The page there stays, if the new version's does not open.
        if (mine === opened) load().catch(() => {});
      });
      // Closed while it was still opening.
      if (window !== shown) return opened.close();
      const before = mine;
      page = mine = opened;
      shown.webview.setNavigationRules(["^*", `${new URL(opened.url).origin}/*`]);
      shown.webview.loadURL(opened.url);
      before?.close();
    };
    shown.webview.on("new-window-open", ({ data }) => browse(data.detail));
    await load();
    await refresh();
  } catch (error) {
    await failed((error as Error).message);
    if (window && !page) window.close();
    else void closed();
  } finally {
    opening = false;
  }
}

/** With no tray there would be no way back to the app: it says so, and stays if asked to. */
async function closed(): Promise<void> {
  if (tray || leaving) return refresh();
  while (busy) await Bun.sleep(200);
  if (window || leaving) return;
  if (holds) await leave(true);
  else quit();
}

function quit(): void {
  leaving = true;
  page?.close();
  Utils.quit();
}

/** Ends the node with all it runs, and the app. Work in the middle is asked about first. */
const leave = (always = false): Promise<void> => alone(() => askAndLeave(always));

async function askAndLeave(always: boolean): Promise<void> {
  // Paused, those it had go on without it.
  const open = lastOpen;
  const working = status?.running === true && status.idle === false;
  if (always || open || working) {
    const work = open > 0 || working;
    const { response } = await ask({
      type: "question",
      title: "devpit Agents",
      message: words.leaveAsk,
      detail: work ? words.leaveTell(open, working) : words.noTray,
      buttons: work
        ? [words.leaveNow, words.leaveLater, words.cancel]
        : [words.leave, words.cancel],
      cancelId: work ? 2 : 1,
    });
    if (work && response === 1) return held.finish();
    if (response !== 0) {
      if (held.finishing) held.stay();
      if (!tray && !window) await show();
      return;
    }
  }
  leaving = true;
  if (!(await held.quit()))
    await ask({
      type: "warning",
      title: "devpit Agents",
      message: words.notAll,
      detail: words.notAllTell,
    });
  quit();
}

async function askToQuit(): Promise<void> {
  if (holds) return leave();
  if (status?.running && status.autostart !== undefined) {
    const { response } = await ask({
      type: "question",
      title: "devpit Agents",
      message: words.quitAsk,
      detail: words.quitTell,
      buttons: [words.keep, words.stopToo, words.cancel],
      cancelId: 2,
    });
    if (response !== 0 && response !== 1) return;
    if (response === 1) await alone(() => service("service", "stop"));
  }
  quit();
}

async function service(...args: string[]): Promise<void> {
  const done = await node.run(...args);
  if (!done.ok) await failed(done.err);
}

/** Whether the node the app started stays up, and reaches the cloud where the one before did. */
async function cameUp(connected: boolean): Promise<boolean> {
  for (const until = Date.now() + 60_000; Date.now() < until; await Bun.sleep(500)) {
    if (!held.steady) continue;
    const now = await node.status();
    if (!connected || (now?.running && now.connected)) return true;
  }
  return false;
}

/** Puts the service back; the node starts again in the app where that fails. */
async function giveBack(): Promise<string | undefined> {
  await held.stop();
  const done = await node.run("service", "from-app");
  if (!done.ok) {
    held.start();
    return done.err;
  }
  holds = undefined;
  await node.held();
  return undefined;
}

/** From the service to the app. What does not come up well is undone. */
async function move(): Promise<void> {
  if (holds) return;
  const { response } = await ask({
    type: "question",
    title: "devpit Agents",
    message: words.moveAsk,
    detail: words.moveTell,
    buttons: [words.moveNow, words.notNow],
    cancelId: 1,
  });
  if (response !== 0) return;
  const before = status;
  if (!before?.app) {
    // It restarts the service, and goes back by itself.
    const updated = await node.run("update");
    await refresh();
    if (!status?.app) return failed(updated.err || words.old);
  }
  const done = await node.run("service", "to-app");
  if (!done.ok) {
    await failed(done.err);
    // With the service gone half way, the app is what runs the node.
    return hold();
  }
  await node.held();
  holds = { back: true };
  held.start();
  if (await cameUp(before?.connected === true)) startAtLogin(env, before?.autostart === true);
  else await failed(`${words.moveFailed}. ${(await giveBack()) ?? words.moveUndone}`);
}

async function back(): Promise<void> {
  if (!holds) return;
  const { response } = await ask({
    type: "question",
    title: "devpit Agents",
    message: words.backAsk,
    detail: words.backTell,
    buttons: [words.backNow, words.cancel],
    cancelId: 1,
  });
  if (response !== 0) return;
  const why = await giveBack();
  if (why !== undefined) await failed(why);
}

async function autostart(): Promise<void> {
  if (!holds) return service("config", "set", "autostart", status?.autostart ? "off" : "on");
  startAtLogin(env, !startsAtLogin(env));
}

/** The page's Start. With neither the app nor a service to run it, the app takes it. */
const startFromPage = (): void => {
  if (holds || status?.autostart !== undefined) actions.start();
  else void alone(hold);
};

const actions: Record<Action, () => unknown> = {
  open: () => show(),
  web: () => Utils.openExternal(WEB),
  start: () => alone(async () => (holds ? held.start() : service("service", "start"))),
  stop: () => alone(() => (holds ? held.stop() : service("service", "stop"))),
  restart: () => alone(() => service("service", "restart")),
  autostart: () => alone(autostart),
  move: () => alone(move),
  back: () => alone(back),
  quit: askToQuit,
};

if (!(await onlyOne(env, () => void show()))) Utils.quit();
else {
  if (await hasTray(env)) {
    tray = new Tray({ title: "devpit Agents", image: join(RESOURCES, "assets", "tray-off.png") });
    tray.on("tray-clicked", ({ data }) => {
      if (Object.hasOwn(actions, data.action)) void actions[data.action as Action]();
    });
  }
  if (!env[IN_TRAY]) await show();
  else {
    await alone(hold);
    // With no tray icon, a window out of the way is all there is to come back to.
    if (!tray && holds) await show(true);
    else if (!tray) quit();
  }
}
