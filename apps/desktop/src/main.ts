import "./quiet.ts";
import { join } from "node:path";
import { BrowserWindow, Tray, Utils } from "electrobun/main";
import { external, hasTray, IN_TRAY, onlyOne, startAtLogin, startsAtLogin } from "./desktop.ts";
import { HeldNode } from "./held.ts";
import { type Action, type Hold, menuOf } from "./menu.ts";
import { LocalNode, type Page, type Status } from "./node.ts";
import { wordsFor } from "./words.ts";

const WEB = "https://agents.devpit.app/";
const RESOURCES = join(import.meta.dir, "..");
const env = process.env;
const words = wordsFor(env);
const node = new LocalNode();

let window: BrowserWindow | undefined;
let page: Page | undefined;
let opening = false;
let status: Status | undefined;
let tray: Tray | undefined;
let watching = false;
/** The app runs the node itself, and has the service it took the place of to go back to. */
let holds: { back: boolean } | undefined;
let moving = false;
let leaving = false;

const held = new HeldNode({
  spawn: () => node.spawn(),
  changed: () => void refresh(),
  ended: () => quit(),
  // What moves it tells itself, and undoes it.
  failing: () => {
    if (!moving) void failed(`${words.failing}\n${node.log}`);
  },
});

const failed = (why: string) =>
  Utils.showMessageBox({
    type: "error",
    title: "devpit Agents",
    message: words.failed,
    detail: why,
  });

async function refresh(): Promise<void> {
  status = node.binary() ? await node.status() : undefined;
  if (!watching) watching = node.watch(() => void refresh());
  tray?.setImage(join(RESOURCES, "assets", status?.connected ? "tray-on.png" : "tray-off.png"));
  const hold: Hold | undefined = holds && {
    on: held.on,
    finishing: held.finishing,
    autostart: startsAtLogin(env),
    back: holds.back,
  };
  tray?.setMenu(menuOf(status, words, hold));
  if (!holds && !moving && status?.autostart !== undefined) startAtLogin(env, status.autostart);
}

/**
 * Has the app run the node, unless a service or a terminal does. Nothing is
 * taken from a service unasked.
 */
async function hold(): Promise<void> {
  if (holds || !node.binary()) return;
  let how = await node.held();
  await refresh();
  if (status?.autostart !== undefined || (status?.running && !how)) return;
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
  const { response } = await Utils.showMessageBox({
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
    if (!node.binary() && !(await install())) return closed();
    await hold();
    // Opened by itself, so the page's own try right after is the same one.
    let last = { link: "", at: 0 };
    const browse = (detail: unknown) => {
      const link = external(detail);
      if (!link || (link === last.link && Date.now() - last.at < 2000)) return;
      last = { link, at: Date.now() };
      Utils.openExternal(link);
    };
    const mine = await node.openPage(browse);
    page = mine;
    const base = new URL(mine.url).origin;
    const shown = new BrowserWindow({
      title: "devpit Agents",
      url: mine.url,
      frame: { width: 900, height: 760 },
      sandbox: true,
      navigationRules: JSON.stringify(["^*", `${base}/*`]),
    });
    window = shown;
    if (small) shown.minimize();
    shown.webview.on("new-window-open", ({ data }) => browse(data.detail));
    shown.on("close", () => {
      mine.close();
      page = window = undefined;
      closed();
    });
    await refresh();
  } catch (error) {
    await failed((error as Error).message);
    closed();
  } finally {
    opening = false;
  }
}

/** With no tray there would be no way back to the app: it says so, and stays if asked to. */
function closed(): void {
  if (tray || leaving) void refresh();
  else if (holds) void leave(true);
  else quit();
}

function quit(): void {
  leaving = true;
  page?.close();
  Utils.quit();
}

/** Ends the node with all it runs, and the app. Work in the middle is asked about first. */
async function leave(always = false): Promise<void> {
  if (leaving) return;
  await refresh();
  const open = status?.running ? (status.sessions ?? 0) : 0;
  const working = status?.running === true && status.idle === false;
  if (always || open || working) {
    const work = open > 0 || working;
    const { response } = await Utils.showMessageBox({
      type: "question",
      title: "devpit Agents",
      message: words.leaveAsk,
      detail: work ? words.leaveTell(open, working) : words.noTray,
      buttons: work
        ? [words.leaveNow, words.leaveLater, words.cancel]
        : [words.leave, words.cancel],
      cancelId: work ? 2 : 1,
    });
    if (work && response === 1) {
      held.finish();
      return refresh();
    }
    if (response !== 0) {
      if (held.finishing) held.stay();
      if (!tray && !window) await show();
      return refresh();
    }
  }
  leaving = true;
  if (!(await held.quit()))
    await Utils.showMessageBox({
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
    const { response } = await Utils.showMessageBox({
      type: "question",
      title: "devpit Agents",
      message: words.quitAsk,
      detail: words.quitTell,
      buttons: [words.keep, words.stopToo, words.cancel],
      cancelId: 2,
    });
    if (response !== 0 && response !== 1) return;
    if (response === 1) await service("service", "stop");
  }
  quit();
}

async function service(...args: string[]): Promise<void> {
  const done = await node.run(...args);
  if (!done.ok) await failed(done.err);
  await refresh();
}

/** Whether the node the app started stays up, and reaches the cloud where the one before did. */
async function cameUp(connected: boolean): Promise<boolean> {
  for (const until = Date.now() + 60_000; Date.now() < until; await Bun.sleep(500)) {
    if (!held.steady) continue;
    const now = await node.status();
    if (!connected || (now.running && now.connected)) return true;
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
  if (holds || moving) return;
  const { response } = await Utils.showMessageBox({
    type: "question",
    title: "devpit Agents",
    message: words.moveAsk,
    detail: words.moveTell,
    buttons: [words.moveNow, words.notNow],
    cancelId: 1,
  });
  if (response !== 0) return;
  moving = true;
  try {
    const before = status;
    if (!before?.app) {
      // It restarts the service, and goes back by itself.
      const updated = await node.run("update");
      await refresh();
      if (!status?.app) return void (await failed(updated.err || words.old));
    }
    const done = await node.run("service", "to-app");
    if (!done.ok) return void (await failed(done.err));
    await node.held();
    holds = { back: true };
    held.start();
    if (await cameUp(before?.connected === true)) startAtLogin(env, before?.autostart === true);
    else await failed(`${words.moveFailed}. ${(await giveBack()) ?? words.moveUndone}`);
  } finally {
    moving = false;
    await refresh();
  }
}

async function back(): Promise<void> {
  if (!holds || moving) return;
  const { response } = await Utils.showMessageBox({
    type: "question",
    title: "devpit Agents",
    message: words.backAsk,
    detail: words.backTell,
    buttons: [words.backNow, words.cancel],
    cancelId: 1,
  });
  if (response !== 0) return;
  moving = true;
  try {
    const why = await giveBack();
    if (why !== undefined) await failed(why);
  } finally {
    moving = false;
    await refresh();
  }
}

async function autostart(): Promise<void> {
  if (!holds) return service("config", "set", "autostart", status?.autostart ? "off" : "on");
  startAtLogin(env, !startsAtLogin(env));
  await refresh();
}

const actions: Record<Action, () => unknown> = {
  open: () => show(),
  web: () => Utils.openExternal(WEB),
  start: () => (holds ? held.start() : service("service", "start")),
  stop: () => (holds ? held.stop() : service("service", "stop")),
  restart: () => service("service", "restart"),
  autostart,
  move,
  back,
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
  await hold();
  await refresh();
  // With no tray icon, a window out of the way is all there is to come back to.
  if (!env[IN_TRAY]) await show();
  else if (!tray) await show(true);
}
