import type { MenuItem } from "electrobun/main";
import type { Status } from "./node.ts";
import type { Words } from "./words.ts";

export type Action = "open" | "web" | "start" | "stop" | "restart" | "autostart" | "quit";

/** How the node is, in a few words. */
export function told(status: Status | undefined, words: Words): string {
  if (!status) return words.missing;
  if (!status.running) return status.paired ? words.stopped : words.unpaired;
  if (!status.paired) return words.unpaired;
  if (!status.connected) return words.offline;
  return status.sessions
    ? `${words.connected}, ${words.sessions(status.sessions)}`
    : words.connected;
}

/** The tray's menu; `status` is undefined with no node installed. */
export function menuOf(status: Status | undefined, words: Words): MenuItem[] {
  const item = (action: Action, label: string): MenuItem => ({ type: "normal", label, action });
  const service: MenuItem[] =
    status?.autostart === undefined
      ? []
      : [
          status.running ? item("stop", words.stop) : item("start", words.start),
          ...(status.running ? [item("restart", words.restart)] : []),
          {
            type: "checkbox",
            label: words.autostart,
            action: "autostart",
            checked: status.autostart,
          },
          { type: "divider" },
        ];
  return [
    { type: "normal", label: told(status, words), enabled: false },
    { type: "divider" },
    item("open", words.open),
    item("web", words.web),
    { type: "divider" },
    ...service,
    item("quit", words.quit),
  ];
}
