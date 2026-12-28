#!/usr/bin/env bun
import {
  askConnector,
  asksConnector,
  guardCall,
  heldBack,
  postBarred,
  postHook,
  runMcpProxy,
} from "@devpit/node-core/helpers";

const stdin = () => new Response(Bun.stdin.stream()).text().catch(() => "");

/**
 * The binary's entry. A session's CLI starts `hook` at every tool call and
 * keeps an `mcp-proxy` per server, so those two load nothing of the node; any other
 * command loads the rest.
 */
async function main(args: string[]): Promise<number> {
  const [command, event, ...rest] = args;
  if (command === "hook") {
    if (event === "PreToolUse") {
      // The level guard: decides alone, from the call, its own arguments and the folders file they name.
      const call = guardCall(rest[0] ?? "", rest[1] ?? "", await stdin(), rest.slice(2));
      if (call) process.stdout.write(`${JSON.stringify(call.answer)}\n`);
      if (call?.barred) await postBarred(process.env, call.barred);
    } else if (["Connector", "ConnectorWrite", "ConnectorDelete"].includes(event ?? "")) {
      const answer =
        event === "Connector"
          ? await askConnector(rest[0] ?? "", await stdin())
          : asksConnector(
              await stdin(),
              rest,
              process.env.DEVPIT_SESSION_DIR,
              event === "ConnectorDelete" ? "deletes" : undefined,
            );
      if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
    } else {
      // Called by a session's Claude Code hooks; never fails the CLI.
      const notice = await postHook(process.env, event ?? "", await stdin());
      const answer = event === "NextCall" ? heldBack(notice ?? "") : { systemMessage: notice };
      if (notice) process.stdout.write(`${JSON.stringify(answer)}\n`);
    }
    return 0;
  }
  if (command === "mcp-proxy") {
    // A session's stdio MCP server, started by its Claude Code: the devpit MCP, or a connection by name.
    const write = (line: string) => void process.stdout.write(`${line}\n`);
    await runMcpProxy(process.env, Bun.stdin.stream(), write, event);
    return 0;
  }
  if (command === "sealed-shell") {
    // The shell of a session opened as one that only read, by a node from before: its guard asks now.
    // One already let through to be closed in, as the version changed, is not run open.
    if (rest.some((arg) => arg.includes("DEVPIT_SEALED"))) return 126;
    const shell = Bun.spawnSync(["/bin/bash", "--noprofile", "--norc", ...rest], {
      cwd: process.env.DEVPIT_SEALED_AT ?? process.cwd(),
      stdio: ["inherit", "inherit", "inherit"],
    });
    return shell.exitCode ?? 126;
  }
  if (command === "closed-cli") {
    // A CLI that works for an agent, other than those the node knows whole. Closed in or not at all.
    const { closedCli } = await import("@devpit/node-core/closed");
    try {
      closedCli(event ?? "", rest);
    } catch (error) {
      process.stderr.write(`devpit Agents: it did not start: ${(error as Error).message}\n`);
      return 126;
    }
  }
  // Behind the barrier between a team's people: what becomes their CLI, and what tries to cross it.
  if (command === "people-enter" || command === "people-probe") {
    const { becomeScoped, tryAttempts } = await import("@devpit/node-core/people");
    if (command === "people-enter") becomeScoped(args.slice(1));
    process.stdout.write(JSON.stringify(await tryAttempts(JSON.parse(event ?? "{}"))));
    return 0;
  }
  if (command === "session-host") {
    // Holds one session's terminal where there is no tmux; the node starts it.
    const { runSessionHost } = await import("@devpit/node-core/host");
    await runSessionHost(Bun.stdin.stream());
    return 0;
  }
  return (await import("./cli.ts")).cli(args);
}

process.exitCode = await main(process.argv.slice(2));
