import type { MenuItem } from "electrobun/main";
import type { Status } from "./node.ts";
import type { Words } from "./words.ts";

export type Action =
  | "open"
  | "web"
  | "start"
  | "stop"
  | "restart"
  | "autostart"
  | "move"
  | "back"
  | "quit";

/** How the app has the node: held by itself, and whether it starts with the computer. */
export type Hold = {
  on: boolean;
  finishing: boolean;
  autostart: boolean;
  /** There was a service, to go back to. */
  back: boolean;
};

/** How the node is, in a few words. */
export function told(status: Status | undefined, words: Words, hold?: Hold): string {
  if (!status) return words.missing;
  if (hold?.finishing) return words.finishing;
  if (!status.running) return status.paired ? words.stopped : words.unpaired;
  if (!status.paired) return words.unpaired;
  if (!status.connected) return words.offline;
  return status.sessions
    ? `${words.connected}, ${words.sessions(status.sessions)}`
    : words.connected;
}

/** The tray's menu; `status` is undefined with no node installed, `hold` while the app holds none. */
export function menuOf(
  status: Status | undefined,
  words: Words,
  hold?: Hold,
  /** Something of the node's is under way: no other is asked for meanwhile. */
  busy = false,
): MenuItem[] {
  const off = busy ? { enabled: false } : {};
  const item = (action: Action, label: string): MenuItem => ({
    type: "normal",
    label,
    action,
    ...(action === "open" || action === "web" ? {} : off),
  });
  const autostart = (checked: boolean): MenuItem => ({
    type: "checkbox",
    label: words.autostart,
    action: "autostart",
    checked,
    ...off,
  });
  let node: MenuItem[] = [];
  if (hold)
    node = [
      hold.on ? item("stop", words.stop) : item("start", words.start),
      autostart(hold.autostart),
      ...(hold.back ? [item("back", words.back)] : []),
      { type: "divider" },
    ];
  else if (status?.autostart !== undefined)
    node = [
      status.running ? item("stop", words.stop) : item("start", words.start),
      ...(status.running ? [item("restart", words.restart)] : []),
      autostart(status.autostart),
      item("move", words.move),
      { type: "divider" },
    ];
  const { version, failed } = status?.update ?? {};
  return [
    { type: "normal", label: told(status, words, hold), enabled: false },
    ...(status?.asked ? [item("open", words.asked)] : []),
    ...(version && !failed ? [item("open", words.newVersion(version))] : []),
    { type: "divider" },
    item("open", words.open),
    item("web", words.web),
    { type: "divider" },
    ...node,
    item("quit", words.quit),
  ];
}
