import "./quiet.ts";
import { join } from "node:path";
import { BrowserWindow, Tray, Utils } from "electrobun/main";
import { external, hasTray, IN_TRAY, onlyOne, startAtLogin } from "./desktop.ts";
import { type Action, menuOf } from "./menu.ts";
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
  tray?.setMenu(menuOf(status, words));
  if (tray && status?.autostart !== undefined) startAtLogin(env, status.autostart);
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
  const ran = Bun.spawn(["sh", join(RESOURCES, "node.sh")], {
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

async function open(): Promise<void> {
  if (window) return window.activate();
  if (opening) return;
  opening = true;
  try {
    if (!node.binary() && !(await install())) return closed();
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

/** With no tray there would be no way back to the app. */
function closed(): void {
  if (!tray) quit();
  else void refresh();
}

function quit(): void {
  page?.close();
  Utils.quit();
}

async function askToQuit(): Promise<void> {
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

const actions: Record<Action, () => unknown> = {
  open,
  web: () => Utils.openExternal(WEB),
  start: () => service("service", "start"),
  stop: () => service("service", "stop"),
  restart: () => service("service", "restart"),
  autostart: () => service("config", "set", "autostart", status?.autostart ? "off" : "on"),
  quit: askToQuit,
};

if (!(await onlyOne(env, () => void open()))) Utils.quit();
else {
  if (await hasTray(env)) {
    tray = new Tray({ title: "devpit Agents", image: join(RESOURCES, "assets", "tray-off.png") });
    tray.on("tray-clicked", ({ data }) => {
      if (Object.hasOwn(actions, data.action)) void actions[data.action as Action]();
    });
  }
  await refresh();
  if (!env[IN_TRAY]) await open();
  else if (!tray) quit();
}
