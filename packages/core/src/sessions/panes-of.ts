import { join } from "node:path";
import { windows } from "../windows/path.ts";
import { HostedPanes } from "./hosted.ts";
import type { Panes } from "./panes.ts";
import { Tmux, tmuxSocketFor } from "./tmux.ts";

/** The terminals of a node home's sessions; `host` is the argv of `devpit-node session-host`. */
export function panesOf(home: string, host: string[]): Panes {
  return windows
    ? new HostedPanes(join(home, "panes"), host)
    : new Tmux(tmuxSocketFor(home), join(home, "tmux.conf"));
}
