import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A fake interactive `claude` for tmux tests. It reads --settings for its
 * hooks, runs SessionStart, then answers each pasted (bracketed) or typed
 * line with `GOT<<text>>` and runs Stop; `please-ask` runs Notification (its text $FAKE_ASK when set) and
 * `please-exit` exits with 3. Its argv goes to $FAKE_CLAUDE_LOG.argv and its
 * variable names to $FAKE_CLAUDE_LOG.env. With
 * FAKE_TRUST=1 it first shows the folder trust menu as Claude Code 2.1 does,
 * starting on "No, exit"; choosing No exits with 1. FAKE_TRUST=2.1.353 words it as
 * that version does, and puts the first choice back on No. With FAKE_MENU=1 it then
 * shows a project MCP server menu whose Enter approves ($FAKE_CLAUDE_LOG.approved),
 * redrawn from the cursor up as Claude Code does;
 * FAKE_FIRST=1 comes before all of these: the screens a new profile has in Claude Code 2.1.358, the
 * theme and the security notes, each gone with an Enter; what is typed there goes to $FAKE_CLAUDE_LOG.first.
 * FAKE_MENU=project shows it unless the servers of the CLI's own are off, and
 * FAKE_MENU=after-start shows it right after firing SessionStart. `please-permission`
 * draws a permission dialog (FAKE_PERMISSION=edit for the edit one, =timed for one of a tool
 * whose dialog has no separators and counts down the seconds until it is refused; with
 * FAKE_AGAIN another like it takes its place at once, but for the `command`, `cwd` or `options`
 * that JSON holds) whose
 * chosen option goes to $FAKE_CLAUDE_LOG.chose, other keys to .typed; FAKE_DROP_ENTER is how many Enters it loses. `--help`
 * lists the permission modes, $FAKE_MODES (comma separated) when set.
 * With FAKE_PROMPT=1 it keeps an input line of its own as Claude Code does, where
 * `/exit` leaves ($FAKE_CLAUDE_LOG.left); FAKE_LATE_INPUT is for how many ms it has
 * none yet, though SessionStart ran: what comes meanwhile is in it once drawn, its Enter a newline. It starts what FAKE_CHILDREN names
 * (comma separated): `child`, `deaf` (ignores SIGTERM) and `daemon` (a terminal
 * session of its own), with every pid in $FAKE_CLAUDE_LOG.pids. FAKE_DEAF=1
 * ignores SIGTERM and `/exit`. `please-work` never ends its turn; Esc stops it as
 * in Claude Code, which says so in its transcript and fires no hook
 * (`please-work-behind` leaves a command of its own running). And
 * `please-background` ends it with a task still running; `please-wake` too, and
 * that task asks for a permission once $FAKE_CLAUDE_LOG.wake is there.
 * FAKE_ANSWERS=1 has an Esc in that box find an answer begun, and FAKE_QUEUED a prompt that is
 * taken as soon as the turn is stopped. FAKE_VIEW=1 has the first Esc only close a view.
 * FAKE_BOX=1 always draws that input in its box; FAKE_FOLD=1 shows a paste of many
 * lines as Claude Code does, folded; FAKE_EXAMPLE=1 shows an example in its box until
 * its first prompt; FAKE_RECORD=1 writes each prompt in its transcript.
 * `please-question` ends its turn with the text of $FAKE_QUESTION on screen, a menu whose Enter
 * chooses ($FAKE_CLAUDE_LOG.chose); so does a paste with `please-over`, before it is in the input.
 * `please-form` shows each form of $FAKE_FORMS (a JSON list of `message`, `fields` and
 * `tell`, false for no hook) as Claude Code draws an MCP server's; what was answered goes to
 * $FAKE_CLAUDE_LOG.forms. FAKE_DEAF_ENTER=1 has them ignore Enter.
 * `please-tick` never ends its turn either, and draws the seconds as it goes. FAKE_MUTE=1 has no hook but SessionStart,
 * and FAKE_SUBMIT=1 says it took a prompt, as Claude Code does (off, as most tests count on).
 * FAKE_NO_HOOKS=1 runs no hook, whatever it is given.
 * Every prompt goes to $FAKE_CLAUDE_LOG.got, one JSON text a line. `please-hold` works until that file is there. `please-race` works until that file is there, then ends its turn with such a
 * prompt already on screen.
 */
export async function fakeClaudeTui(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "claude");
  const script = `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === "--help") {
  // As Claude Code 2.1 lists them; FAKE_MODES names others.
  const modes = (process.env.FAKE_MODES ?? "acceptEdits,auto,bypassPermissions,manual,dontAsk,plan").split(",");
  console.log("  --permission-mode <mode>  Permission mode to use for the session\\n      (choices: " + modes.map((m) => '"' + m + '"').join(", ") + ")");
  process.exit(0);
}
if (argv[1] === "/compact") {
  await Bun.write(process.env.FAKE_CLAUDE_LOG + ".compacted", argv.join("\\n"));
  console.log('{"type":"system","subtype":"compact_boundary"}');
  process.exit(0);
}
if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".argv", argv.join("\\n"));
if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".env", Object.keys(process.env).join("\\n"));
if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".suggestion", String(process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION));
const settingsPath = argv[argv.indexOf("--settings") + 1];
const settings = settingsPath ? await Bun.file(settingsPath).json() : { hooks: {} };
const transcript = process.env.FAKE_TRANSCRIPT ?? "";
/** The mode its person switched it to, told by every hook of the main conversation. */
let mode;
// Its modes without hooks, from the settings given, the person's own, then the environment.
const own = await Bun.file(process.env.HOME + "/.claude/settings.json").json().catch(() => ({}));
const hookless = process.env.FAKE_NO_HOOKS === "1" || ["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"].some((name) =>
  !["", "0"].includes(settings.env?.[name] ?? own.env?.[name] ?? process.env[name] ?? ""));
async function hook(event, extra = {}) {
  if (hookless || (process.env.FAKE_MUTE === "1" && event !== "SessionStart")) return;
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
  if (!command) return;
  const proc = Bun.spawn(["sh", "-c", command], {
    stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: event, session_id: "x", transcript_path: transcript, ...(mode ? { permission_mode: mode } : {}), ...extra })),
    stdout: "pipe",
    stderr: "ignore",
  });
  const said = await new Response(proc.stdout).text();
  if (said && process.env.FAKE_CLAUDE_LOG) require("node:fs").appendFileSync(process.env.FAKE_CLAUDE_LOG + ".said", said);
  await proc.exited;
}
const deaf = process.env.FAKE_DEAF === "1";
if (deaf) process.on("SIGTERM", () => {});
const CHILDREN = {
  child: ["sleep", "600"],
  deaf: ["sh", "-c", "trap '' TERM; while :; do sleep 1; done"],
  // What starts it ends at once, as with any daemon: it has no parent here.
  daemon: ["sh", "-c", 'setsid sleep 601 & printf %s $! > "$FAKE_CLAUDE_LOG.daemon"'],
};
if (process.env.FAKE_CHILDREN) {
  const pids = [process.pid];
  for (const kind of process.env.FAKE_CHILDREN.split(",")) {
    const proc = Bun.spawn(CHILDREN[kind], { stdio: ["ignore", "ignore", "ignore"] });
    if (kind === "daemon") await proc.exited;
    pids.push(kind === "daemon" ? Number(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".daemon").text()) : proc.pid);
  }
  await Bun.write(process.env.FAKE_CLAUDE_LOG + ".pids", pids.join("\\n"));
}
if (process.env.FAKE_FIRST) {
  process.stdin.setRawMode(true);
  for (const shown of [
    " Let's get started.\\n\\n Choose the text style that looks best with your terminal\\n To change this later, run /theme\\n\\n \\u276f \\u2714 Auto (match terminal)\\n     Dark mode\\n     Light mode\\n\\n \\u2191/\\u2193 to navigate \\u00b7 enter to continue \\u00b7 ctrl+t to disable highlighting\\n",
    " Security notes:\\n\\n 1. Claude can make mistakes.\\n    You're responsible for Claude's actions and should always\\n    review them, especially when running code.\\n\\n 2. Due to prompt injection risks, only use it with code you trust\\n    Learn more: https://code.claude.com/docs/en/security\\n\\n Press Enter to continue\\n",
  ])
    await new Promise((resolve) => {
      const on = (data) => {
        require("node:fs").appendFileSync(process.env.FAKE_CLAUDE_LOG + ".first", String(data));
        if (!String(data).includes("\\r")) return;
        process.stdin.off("data", on);
        resolve();
      };
      process.stdin.on("data", on);
      process.stdout.write("\\x1b[2J\\x1b[HWelcome to Claude Code v2.1.358\\n\\n" + shown);
    });
  process.stdin.setRawMode(false);
  process.stdout.write("\\x1b[2J\\x1b[H");
}
if (process.env.FAKE_TRUST) {
  const newer = process.env.FAKE_TRUST.startsWith("2.1.353");
  // So it says in a folder inside a repository.
  const what = process.env.FAKE_TRUST.endsWith("inside") ? "repository" : "folder";
  let yes = false;
  let moved = false;
  const render = () =>
    process.stdout.write(
      "\\x1b[2J\\x1b[H " +
        (newer
          ? "Trust this " + what + "?\\n\\n " + process.cwd() + "\\n\\n Files here can run code without asking. Learn more\\n\\n"
          : "Quick safety check: Is this a project you created or one you trust?\\n\\n") +
        (yes ? "   No, exit\\n \\u276f Yes, I trust this " : " \\u276f No, exit\\n   Yes, I trust this ") + what + "\\n" +
        "\\n enter to confirm" + (newer ? " \\u00b7 esc to cancel" : "") + "\\n",
    );
  // As the CLI does, it listens before it draws: a key sent once it shows is never lost.
  process.stdin.setRawMode(true);
  render();
  const trusted = await new Promise((resolve) => {
    const on = (data) => {
      const keys = String(data);
      if (keys.includes("\\x1b[B") || keys.includes("\\x1b[A")) {
        yes = !yes;
        render();
        if (newer && !moved) setTimeout(() => { yes = false; render(); }, 45);
        moved = true;
      } else if (keys.includes("\\r")) {
        process.stdin.off("data", on);
        resolve(yes);
      }
    };
    process.stdin.on("data", on);
  });
  process.stdin.setRawMode(false);
  if (!trusted) {
    console.log("Claude Code didn't start because this folder isn't trusted.");
    process.exit(1);
  }
  process.stdout.write("\\x1b[2J\\x1b[H");
}
async function menu() {
  const options = ["1. Use this and all future MCP servers in this project", "2. Continue without using this MCP server"];
  let at = 0;
  const choices = () => options.map((o, i) => "\\x1b[K" + (i === at ? " \\u276f " : "   ") + o + "\\r\\n").join("");
  // The cursor rests on the option chosen, and the next drawing starts from there.
  const rest = () => "\\x1b[" + (options.length - at) + "A";
  process.stdin.setRawMode(true);
  process.stdout.write(
    " New MCP server found in .mcp.json: evil\\r\\n\\r\\n" + choices() + "\\r\\n Enter to confirm \\u00b7 Esc to reject\\r\\x1b[1A" + rest(),
  );
  await new Promise((resolve) => {
    const on = (data) => {
      const keys = String(data);
      const to = keys.includes("\\x1b[B") ? 1 : keys.includes("\\x1b[A") ? 0 : at;
      if (to !== at) {
        const up = at ? "\\x1b[" + at + "A" : "";
        at = to;
        process.stdout.write("\\r" + up + choices() + rest());
      }
      if (!keys.includes("\\r")) return;
      process.stdin.off("data", on);
      resolve();
    };
    process.stdin.on("data", on);
  });
  process.stdin.setRawMode(false);
  if (process.env.FAKE_CLAUDE_LOG) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".approved", "1");
  process.stdout.write("\\x1b[2J\\x1b[H");
}
if (process.env.FAKE_MENU === "1") await menu();
// A project's own, offered whatever settings are loaded.
if (process.env.FAKE_MENU === "project" && !argv.includes("--strict-mcp-config")) await menu();
let dialog = false;
let prompts = 0;
let dropped = Number(process.env.FAKE_DROP_ENTER ?? 0);
/** A permission dialog as Claude Code 2.1 draws it; FAKE_PERMISSION=edit draws the edit one. */
async function permission() {
  const edit = process.env.FAKE_PERMISSION === "edit";
  const timed = process.env.FAKE_PERMISSION === "timed";
  const began = Date.now();
  const question = edit ? "Do you want to create a.txt?" : "Do you want to proceed?";
  const options = edit
    ? ["Yes", "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)", "No"]
    : ["Yes", "Yes, and always allow access to /srv/zz from this project", "Yes, and switch to auto mode \\u00b7 auto mode handles these prompts for you", "No"];
  let at = 0;
  const again = process.env.FAKE_AGAIN;
  const step = again ? 1 : ++prompts;
  const next = again && prompts++ > 0 ? JSON.parse(again) : {};
  if (next.options) options.splice(0, options.length, ...next.options);
  let command = next.command || process.env.FAKE_COMMAND || "echo step-" + step;
  // A command wider than the screen is broken, each piece marked, and drawn again when the width changes.
  const pieces = () => {
    const width = process.stdout.columns - 4;
    if (command.length <= width || command.includes("\\n")) return command;
    return command.match(new RegExp(".{1," + width + "}", "g")).map((piece) => "\\u2502 " + piece).join("\\n ");
  };
  // Claude Code reports the exact call just before it shows the dialog.
  const report = () => hook("PermissionRequest", edit
      ? { tool_name: "Write", tool_input: { file_path: process.cwd() + "/a.txt", content: process.env.FAKE_CONTENT ?? "hi" }, cwd: process.cwd() }
      : { tool_name: "Bash", tool_input: { command, description: "Run step " + step }, cwd: next.cwd || process.cwd() });
  // Claude Code reports the call just before the dialog; FAKE_LATE_REQUEST=1 makes the report reach the node after it, and 0 along with its notification.
  if (process.env.FAKE_NO_REQUEST !== "1" && !process.env.FAKE_LATE_REQUEST) await report();
  if (process.env.FAKE_LATE_REQUEST) setTimeout(() => report(), process.env.FAKE_LATE_REQUEST === "1" ? 1500 : 0);
  // One taller than the screen shows its end, every line of its command marked, and says how much is above.
  const render = () => {
    const drawn = (text) => [
      "\\u2500".repeat(40), edit ? " Create file" : " Bash command", edit ? " a.txt" : " Run step " + step,
      "\\u254c".repeat(40), ...text, "\\u254c".repeat(40), " " + question,
      ...options.map((o, i) => (i === at ? " \\u276f " : "   ") + (i + 1) + ". " + o),
    ];
    if (timed) {
      const left = 90 - Math.floor((Date.now() - began) / 1000);
      const says = "automatically block this request in " + Math.floor(left / 60) + "m " + (left % 60) + "s, to avoid holding up an unattended session";
      process.stdout.write("\\x1b[2J\\x1b[H" + ["\\u2500".repeat(40), " Fetch", " Claude Code will " + says, " " + question, ...options.map((o, i) => (i === at ? " \\u276f " : "   ") + (i + 1) + ". " + o)].join("\\n") + "\\n\\n esc to cancel\\n");
      return;
    }
    let lines = drawn([" " + (edit ? "1 hi" : pieces())]).join("\\n").split("\\n");
    const over = lines.length + 3 - process.stdout.rows;
    if (over > 0) lines = [...drawn(command.split("\\n").map((l) => " \\u2502 " + l)).slice(over + 1), " \\u2191 " + (over + 1) + " more lines"];
    else lines.push("");
    process.stdout.write("\\x1b[2J\\x1b[H" + lines.join("\\n") + "\\n tab to amend \\u00b7 esc to cancel" + (over > 0 ? "" : "\\n"));
  };
  dialog = true;
  process.stdin.setRawMode(true);
  render();
  let shownAt = Date.now();
  // Another call's prompt takes the place of this one once the test says so.
  const swap = process.env.FAKE_SWAP && setInterval(async () => {
    if (!(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".swap").exists())) return;
    clearInterval(swap);
    command = process.env.FAKE_SWAP;
    if (process.env.FAKE_SWAP_CWD) next.cwd = process.env.FAKE_SWAP_CWD;
    render();
    shownAt = Date.now();
    await report();
    await Bun.write(process.env.FAKE_CLAUDE_LOG + ".swapped", "");
  }, 10);
  let typed = "";
  process.stdout.on("resize", () => dialog && render());
  const ticks = timed ? setInterval(render, 1000) : undefined;
  const chose = await new Promise((resolve) => {
    let open = true;
    // Keys that come together are taken one by one, in order.
    const on = (data) => {
      for (const keys of String(data).match(/\\x1b(?:\\[[0-9;]*[A-Za-z~]|O[A-Z])|[^\\x1b]|\\x1b/g) ?? []) if (open) press(keys);
    };
    const press = (keys) => {
      if (keys.includes("\\x1b[B") || keys.includes("\\x1bOB")) { at = Math.min(at + 1, options.length - 1); render(); }
      else if (keys.includes("\\x1b[A") || keys.includes("\\x1bOA")) { at = Math.max(at - 1, 0); render(); }
      else if (keys.includes("\\r") && dropped > 0) dropped--;
      // As Claude Code: an Enter on a prompt it has just shown does nothing.
      else if (keys.includes("\\r") && Date.now() - shownAt < Number(process.env.FAKE_FRESH ?? 0)) return;
      else if (keys.includes("\\r")) { open = false; process.stdin.off("data", on); resolve(at + 1); }
      // Scrolled up, only the last line still says that it waits.
      else if (keys.includes("\\x1b[5~")) process.stdout.write("\\x1b[2J\\x1b[H the top of it\\n Waiting for your answer (ctrl+end) \\u2193\\n");
      else if (keys.includes("\\x1b[1;5F")) render();
      else typed += keys;
    };
    process.stdin.on("data", on);
    hook("Notification", { message: "Claude needs your permission to use Bash" });
  });
  clearInterval(ticks);
  process.stdin.setRawMode(false);
  dialog = false;
  if (process.env.FAKE_CLAUDE_LOG) {
    // The choice last: a test waits for it, then reads the keys.
    if (typed) await Bun.write(process.env.FAKE_CLAUDE_LOG + ".typed", typed);
    await Bun.write(process.env.FAKE_CLAUDE_LOG + ".chose", String(chose));
  }
  process.stdout.write("\\x1b[2J\\x1b[H");
  console.log("CHOSE<<" + chose + ">>");
  return options[chose - 1];
}
/** An MCP server's form: its fields, then Accept and Decline side by side. */
async function form({ message, fields = {}, tell = true, drawn = message }) {
  if (tell) await hook("Elicitation", { mcp_server_name: "devflow", mode: "form", message, requested_schema: { type: "object", properties: fields } });
  const [name, field] = Object.entries(fields)[0] ?? [];
  let at = field ? "field" : "decline";
  let value = field?.default;
  const mark = (on) => (on ? "\\u276f " : "  ");
  const render = () => process.stdout.write("\\x1b[2J\\x1b[H" + [
    "\\u2500".repeat(40), "  MCP server \\u201cdevflow\\u201d requests your input", "", ...drawn.split("\\n").map((l) => "  " + l), "",
    ...(field ? ["  " + mark(at === "field") + (field.title ?? name) + ":  " + (typeof value === "boolean" ? (value ? "Yes" : "No") : value ?? "not set"), "      " + (field.description ?? "")] : []),
    "", "  " + mark(at === "accept") + "Accept  " + mark(at === "decline") + "Decline", "",
    "  \\u2191/\\u2193 to navigate" + (at === "field" ? " \\u00b7 backspace to unset \\u00b7 space to toggle" : "") + " \\u00b7 esc to cancel",
  ].join("\\r\\n"));
  dialog = true;
  process.stdin.setRawMode(true);
  render();
  const answer = await new Promise((resolve) => {
    const on = (data) => {
      const key = String(data);
      if (key.endsWith("B")) at = "accept";
      else if (key.endsWith("A") && field) at = "field";
      else if (key.endsWith("C") || key.endsWith("D")) at = at === "accept" ? "decline" : "accept";
      else if (key === " " && at === "field") value = !value;
      else if (key === "\\r" && at !== "field" && process.env.FAKE_DEAF_ENTER !== "1") {
        process.stdin.off("data", on);
        return resolve({ action: at, ...(at === "accept" && field ? { value } : {}) });
      }
      render();
    };
    process.stdin.on("data", on);
  });
  require("node:fs").appendFileSync(process.env.FAKE_CLAUDE_LOG + ".forms", JSON.stringify(answer) + "\\n");
  process.stdin.setRawMode(false);
  dialog = false;
  process.stdout.write("\\x1b[2J\\x1b[H");
}
/** Any other menu: what it says is $FAKE_QUESTION, Enter chooses and Esc leaves it. */
async function question() {
  dialog = true;
  process.stdin.setRawMode(true);
  process.stdout.write("\\x1b[2J\\x1b[H" + process.env.FAKE_QUESTION.replaceAll("\\n", "\\r\\n"));
  const key = await new Promise((resolve) => {
    const on = (data) => {
      const pressed = /[\\r\\x1b]/.exec(String(data).replace(/\\x1b\\[20[01]~/g, ""))?.[0];
      if (!pressed) return;
      process.stdin.off("data", on);
      resolve(pressed);
    };
    process.stdin.on("data", on);
  });
  if (key === "\\r") await Bun.write(process.env.FAKE_CLAUDE_LOG + ".chose", "1");
  dialog = false;
  process.stdout.write("\\x1b[2J\\x1b[H");
}
let paste = null;
async function handle(text) {
  console.log("GOT<<" + text + ">>");
  const { appendFileSync } = require("node:fs");
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG + ".got", JSON.stringify(text) + "\\n");
  if (process.env.FAKE_RECORD === "1")
    appendFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: text }, timestamp: new Date().toISOString() }) + "\\n");
  // process.exit drops writes still queued: a long answer would lose its end.
  const switched = /please-mode (\\w+)/.exec(text)?.[1];
  if (switched) { mode = switched; await hook("UserPromptSubmit"); }
  if (text.includes("please-exit")) { await Bun.sleep(500); process.exit(3); }
  if (text.includes("please-ask")) { await hook("Notification", { message: process.env.FAKE_ASK || "Claude needs your permission to use Bash" }); return; }
  const failure = /please-fail (\\w+) (.*)/.exec(text);
  if (failure) { await hook("StopFailure", { error: failure[1], last_assistant_message: failure[2] }); return; }
  if (text.includes("please-think")) { working = "alone"; boxed = true; return; }
  if (text.includes("please-rest")) { boxed = true; return; }
  if (process.env.FAKE_SUBMIT === "1") await hook("UserPromptSubmit");
  if (text.includes("please-tick")) { let n = 0; setInterval(() => process.stdout.write("\\r" + ++n + "s"), 200); return; }
  if (text.includes("please-work")) { working = text.includes("please-work-behind") ? "behind" : "alone"; return; }
  if (text.includes("please-compact")) { await hook("SessionStart", { source: "compact" }); }
  if (text.includes("please-background")) { await hook("Stop", { background_tasks: [{ id: "b1", status: "running" }] }); return; }
  if (text.includes("please-wake")) {
    await hook("Stop", { background_tasks: [{ id: "b1", status: "running" }] });
    const timer = setInterval(async () => {
      if (!(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".wake").exists())) return;
      clearInterval(timer);
      await permission();
      await hook("Stop");
    }, 50);
    return;
  }
  if (text.includes("please-question")) {
    const shown = question();
    await hook("Stop");
    await shown;
    return;
  }
  if (text.includes("please-box")) {
    working = "alone";
    boxed = true;
    process.stdin.setRawMode(true);
    draw();
    while (!(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".wake").exists())) await Bun.sleep(50);
    await hook("Stop");
    working = "";
    return;
  }
  if (text.includes("please-hold")) {
    while (!(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".wake").exists())) await Bun.sleep(50);
    await hook("Stop");
    return;
  }
  if (text.includes("please-race")) {
    while (!(await Bun.file(process.env.FAKE_CLAUDE_LOG + ".wake").exists())) await Bun.sleep(50);
    const asked = permission();
    while (!dialog) await Bun.sleep(20);
    await hook("Stop", { background_tasks: [{ id: "b1", status: "running" }] });
    await asked;
    await hook("Stop");
    return;
  }
  if (text.includes("please-form")) {
    for (const one of JSON.parse(process.env.FAKE_FORMS)) await form(one);
    await hook("Stop");
    return;
  }
  if (text.includes("please-permission")) {
    if (process.env.FAKE_AGAIN) await permission();
    const chose = await permission();
    // Claude Code ends the turn at a No, with no hook.
    if (process.env.FAKE_NO_STOPS === "1" && chose === "No") interrupted();
    else await hook("Stop");
    return;
  }
  await hook("Stop");
}
async function onLine(line) {
  if (paste === null && line.includes("\\x1b[200~")) paste = [];
  if (paste !== null) {
    paste.push(line);
    if (line.includes("\\x1b[201~")) {
      const text = paste.join("\\n").replace("\\x1b[200~", "").replace("\\x1b[201~", "");
      paste = null;
      await handle(text);
    }
    return;
  }
  if (line.trim()) await handle(line);
}
// Lines from stdin events: the trust menu above already read stdin this way.
let buffer = "";
let lines = Promise.resolve();
const prompting = process.env.FAKE_PROMPT === "1";
let late = Number(process.env.FAKE_LATE_INPUT ?? 0);
let input = "";
let working = "";
function interrupted() {
  const entry = { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, timestamp: new Date().toISOString() };
  require("node:fs").appendFileSync(transcript, JSON.stringify(entry) + "\\n" + JSON.stringify({ type: "last-prompt" }) + "\\n");
  process.stdout.write("\\r\\x1b[KInterrupted\\r\\n");
  if (working === "behind") process.stdout.write("\\r\\n  1 shell \\u00b7 \\u2193 to manage\\x1b[1A");
  working = "";
  draw();
}
/** The input in its box, as Claude Code draws it, with how to stop what runs below it. */
const alwaysBoxed = process.env.FAKE_BOX === "1";
let boxed = alwaysBoxed;
const rule = "\\u2500".repeat(40);
const example = () => process.env.FAKE_EXAMPLE === "1" && !sent ? 'Try "fix lint errors"' : "";
const draw = () =>
  process.stdout.write(
    boxed
      ? "\\x1b[2J\\x1b[H" + [rule, "\\u276f " + (input || example()).replaceAll("\\n", "\\r\\n  "), rule, "  manual mode on" + (working && !input ? " \\u00b7 esc to interrupt" : "")].join("\\r\\n")
      : "\\r\\x1b[K\\u276f " + input,
  );
let sent = "";
let folded;
let fold = "";
/** It lost an Enter. */
let lost = false;
let pastes = 0;
/** Stopped before its answer began: the prompt is back in the input, and nothing is written down. */
function takenBack() {
  working = "";
  input = sent;
  draw();
}
function key(part) {
  if (part === "\\x03") {
    input = "";
    return draw();
  }
  if (part === "\\r" && (folded ?? input).includes("please-lose") && (!lost || (folded ?? input).includes("please-lose-always"))) {
    lost = boxed = true;
    return draw();
  }
  if (part !== "\\r") {
    input += part;
    return draw();
  }
  const text = input;
  input = "";
  if (text === "/exit" && !deaf) {
    require("node:fs").writeFileSync(process.env.FAKE_CLAUDE_LOG + ".left", "1");
    process.stdout.write("\\r\\n");
    process.exit(0);
  }
  if (!text.trim() || text === "/exit") return draw();
  process.stdout.write(boxed ? "\\x1b[2J\\x1b[H" : "\\r\\n");
  boxed = alwaysBoxed;
  sent = text;
  const whole = folded === undefined ? text : text.replace(fold, () => folded);
  folded = undefined;
  lines = lines.then(() => handle(whole)).then(() => {
    process.stdin.setRawMode(true);
    draw();
  });
}
process.stdin.on("data", (data) => {
  // A dialog reads its own keys.
  if (dialog) return;
  if (prompting) {
    if (late) {
      input += String(data).replaceAll("\\x1b[200~", "").replaceAll("\\x1b[201~", "").replaceAll("\\r", "\\n");
      return;
    }
    if (working && String(data) === "\\x1b" && process.env.FAKE_VIEW === "1") {
      process.env.FAKE_VIEW = "";
      return;
    }
    if (working && String(data) === "\\x1b" && process.env.FAKE_QUEUED) {
      // It held a prompt: its turn starts as soon as the one stopped is written down.
      interrupted();
      const entry = { type: "user", message: { role: "user", content: process.env.FAKE_QUEUED }, timestamp: new Date().toISOString() };
      require("node:fs").appendFileSync(transcript, JSON.stringify(entry) + "\\n");
      working = "alone";
      return;
    }
    if (working && String(data) === "\\x1b") return boxed && process.env.FAKE_ANSWERS !== "1" ? takenBack() : interrupted();
    let typed = String(data).replaceAll("\\x1b[200~", "").replaceAll("\\x1b[201~", "");
    if (process.env.FAKE_FOLD === "1" && typed.split("\\n").length > 3) {
      folded = typed;
      typed = fold = "[Pasted text #" + ++pastes + " +" + (typed.split("\\n").length - 1) + " lines]";
    }
    if (typed.includes("please-over")) {
      question().then(draw);
      return;
    }
    for (const part of typed.split(/(\\r)/)) if (part) key(part);
    return;
  }
  buffer += String(data);
  for (let i = buffer.indexOf("\\n"); i >= 0; i = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    lines = lines.then(() => onLine(line));
  }
});
// A Mac's terminal drops what a line has past 1024 characters, unless the program reads it raw, as the real one does.
if (process.platform === "darwin") Bun.spawnSync(["stty", "-icanon", "min", "1"], { stdin: "inherit" });
process.stdout.write("\\x1b[?2004h");
console.log("fake claude ready");
if (prompting) {
  process.stdin.setRawMode(true);
  if (late) {
    boxed = true;
    hook("SessionStart");
    await Bun.sleep(late);
    late = 0;
  }
  draw();
}
if (process.env.FAKE_MENU === "after-start") {
  // SessionStart fires, then a menu draws before the node acts on it.
  hook("SessionStart");
  await menu();
} else await hook("SessionStart");
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}
