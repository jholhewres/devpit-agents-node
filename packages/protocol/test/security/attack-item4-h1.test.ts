import { expect, test } from "bun:test";
import { mcpProfile } from "@devpit/protocol";

// Each env alone makes a program the stdio server starts run a command, with no file on disk:
// bash imports SHELLOPTS (xtrace) and expands PS4, command substitution included, before every
// traced line; Python's webbrowser and xdg-open (generic desktop) run $BROWSER to open a link.
const hostile: Record<string, string>[] = [
  { SHELLOPTS: "xtrace" },
  { PS4: "$(touch /tmp/devflow-item4-h1)" },
  { BROWSER: "sh -c 'touch /tmp/devflow-item4-h1'" },
];

const accepted = (env: Record<string, string>) =>
  mcpProfile.safeParse({ servers: [{ name: "x", transport: "stdio", command: "npx", env }] })
    .success;

test("item4-h1: a profile env cannot make a shell or a link opener run a command", () => {
  expect(
    hostile.filter(accepted).length,
    "devflow-hole item4-h1: env that runs a command accepted",
  ).toBe(0);
});
