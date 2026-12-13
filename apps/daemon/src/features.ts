import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  AnchoredBackend,
  Approvals,
  AssistantAnswers,
  Ceilings,
  CliServers,
  Clock,
  ClosedSessions,
  CloudMemory,
  ConnectionRelay,
  childEnv,
  cloudEndpoint,
  type DevpitNode,
  forwardThrough,
  freeNow,
  InMemoryBackend,
  inScope,
  type Logger,
  McpCommands,
  McpServer,
  Memory,
  Meter,
  Nanobots,
  outsideScope,
  PermissionPolicy,
  type ProcessIdentity,
  projectInScope,
  RanTurns,
  Repositories,
  Resources,
  RunTools,
  SecretStore,
  Sessions,
  SettingSources,
  Summaries,
  Supervisor,
  scopedFolders,
  scopeWithin,
  TerminalInputConsent,
  Terminals,
  Tmux,
  Turns,
  textOutcome,
  tmuxSocketFor,
  turnOf,
  watchChanges,
} from "@devpit/node-core";
import { MEMORY_CLOUD, MEMORY_SUMMARIZE } from "@devpit/protocol";
import { ChoiceLog } from "./choices.ts";
import { reportedChecks } from "./commands/doctor.ts";
import type { CommandContext } from "./context.ts";
import { warnExposed } from "./exposed.ts";
import { selfCommand } from "./install.ts";
import { VERSION } from "./version.ts";

/** A project or company named in a call, refused when outside the caller's scope. */
function projectsOutside(args: Record<string, unknown>, identity: ProcessIdentity) {
  if (typeof args.projectId === "string" && !projectInScope(identity.scope, args.projectId))
    return outsideScope(`project ${args.projectId}`);
  // A company spans projects a scoped agent may not reach.
  if (typeof args.companyId === "string" && identity.scope?.kind === "folders")
    return outsideScope(`company ${args.companyId}`);
  return undefined;
}

/** The node's own answers and checks on the devpit MCP. */
export function registerNodeTools(mcp: McpServer, node: Pick<DevpitNode, "allowList">): void {
  mcp.register("folders_list", async (_args, identity) => {
    const folders = scopedFolders(identity.scope, node.allowList);
    return textOutcome(
      folders.length ? folders.join("\n") : "No folders are allowed on this node yet.",
    );
  });
  // Refused here before the cloud is asked: the node has the final word (ADR-0003).
  const inFolder = (args: Record<string, unknown>, identity: ProcessIdentity) => {
    const check = node.allowList.check(String(args.folder));
    if (!check.ok) return check.reason;
    if (!inScope(identity.scope, check.path)) return outsideScope(String(args.folder));
    return projectsOutside(args, identity);
  };
  mcp.guard("session_start", inFolder);
  mcp.guard("project_create", inFolder);
  // A delegated or learned project must be one the caller's scope names; the target keeps its own.
  mcp.guard("delegate", projectsOutside);
  mcp.guard("project_learn", projectsOutside);
  // A scoped caller never gives an agent more than its own scope.
  const settings = (args: Record<string, unknown>, identity: ProcessIdentity) => {
    const given = args.scope as Parameters<typeof scopeWithin>[1];
    const ids = Array.isArray(args.projectIds) ? args.projectIds.map(String) : [];
    return scopeWithin(identity.scope, given, ids) ? undefined : outsideScope("an agent's scope");
  };
  mcp.guard("agent_create", (args, identity) =>
    // One with no scope works in every folder of this computer.
    (args.scope ?? undefined) === undefined && identity.scope?.kind === "folders"
      ? outsideScope("an agent with no scope; name the folders or projects it may work in")
      : settings(args, identity),
  );
  mcp.guard("agent_update", settings);
}

export function anchoredBin(ctx: CommandContext): string | undefined {
  if (ctx.config.anchored) return ctx.config.anchored;
  const onPath = Bun.which("anchored", { PATH: ctx.env.PATH ?? "" });
  if (onPath) return onPath;
  const fallback = join(ctx.env.HOME || homedir(), ".anchored", "bin", "anchored");
  return Bun.file(fallback).size > 0 ? fallback : undefined;
}

/**
 * How often the operator's own choices are read again, whatever the system told
 * of their files, and how often this computer is checked.
 */
const CHOICES_MS = 60_000;
const CHECKS_MS = 5 * 60_000;
const FIRST_SERVERS_MS = 5000;

/** Keeps the web told of what is chosen and found on this computer; returns how to stop. */
async function reportLocal(
  node: DevpitNode,
  ctx: CommandContext,
  clock: Clock,
  logger: Logger,
): Promise<() => void> {
  const permissions = new PermissionPolicy(ctx.paths.permissions);
  const answers = new AssistantAnswers(ctx.paths.assistantAnswers);
  const input = new TerminalInputConsent(ctx.paths.terminal);
  const ceilings = new Ceilings(ctx.paths.ceilings, undefined, logger);
  const choices = async () => {
    node.noteCeiling(await ceilings.get());
    node.note({
      permissions: await permissions.get(),
      assistantAnswers: await answers.allowed(),
      terminalInput: await input.allowed(),
    });
  };
  const checks = async () => node.note({ checks: await reportedChecks(ctx) });
  const log = new ChoiceLog(ctx, logger);
  await log.look().catch(() => {});
  await choices();
  // Not waited for: systemd may take its time, and nothing here depends on it.
  void checks().catch(() => {});
  const look = () => {
    void choices().catch(() => {});
    void log.look().catch(() => {});
  };
  const own = new Set([ctx.paths.state, log.path].map((path) => basename(path)));
  const stops = [
    // The node's own files change as it works, and are no choice of anyone's.
    watchChanges(ctx.paths.home, look, {
      only: (file) => file.endsWith(".json") && !own.has(file),
    }),
    clock.every(CHOICES_MS, look).cancel,
    clock.every(CHECKS_MS, () => void checks().catch(() => {})).cancel,
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** Keeps the web told which MCP servers the operator's own Claude Code has; returns how to stop. */
function reportCliServers(
  node: DevpitNode,
  commands: McpCommands,
  own: CliServers,
  ctx: CommandContext,
  clock: Clock,
): () => void {
  const look = async () => {
    const servers = (await own.look())?.servers;
    if (servers)
      node.noteCliServers({ cli: "claude", allowed: await commands.cliServersAllowed(), servers });
  };
  const again = () => void look().catch(() => {});
  const commandsFile = basename(ctx.paths.mcpCommands);
  const stops = [
    // Listing them starts each one: after the node's own start.
    clock.after(FIRST_SERVERS_MS, again).cancel,
    clock.every(CHOICES_MS, again).cancel,
    watchChanges(ctx.paths.home, again, { only: (file) => file === commandsFile }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** Starts the devpit MCP, memory and agent turns; returns how to stop them. */
export async function features(
  node: DevpitNode,
  ctx: CommandContext,
  logger: Logger,
): Promise<() => Promise<void>> {
  const credentials = node.credentials;
  const approvals = new Approvals({
    node,
    nodeId: credentials.nodeId,
    path: ctx.paths.approvals,
    keysPath: ctx.paths.approvalKeys,
    logger,
  });
  node.announce("connections");
  const mcp = new McpServer({
    forward: forwardThrough(node.connection),
    version: VERSION,
    logger,
    connections: new ConnectionRelay({
      cloud: cloudEndpoint(credentials.cloud).http,
      version: VERSION,
      permit: (call) => approvals.permit(call),
      logger,
    }),
    ...(ctx.config.mcpPort !== undefined ? { port: ctx.config.mcpPort } : {}),
  });
  const clock = new Clock(undefined, (error) =>
    logger.error("a timer failed", { error: error.message }),
  );
  const found = anchoredBin(ctx);
  // Anchored keeps scopes apart by git root; without git it would pool them.
  const git = Bun.which("git", { PATH: ctx.env.PATH ?? "" });
  if (!found) logger.warn("Anchored not found: memory lasts only while the node runs");
  else if (!git) logger.warn("git not found: memory lasts only while the node runs");
  const bin = git ? found : undefined;
  const memory = new Memory({
    backend: bin
      ? new AnchoredBackend(bin, join(ctx.paths.memory, "anchored-home"), logger, {
          env: ctx.env,
          personalHome: ctx.env.HOME || homedir(),
          clock,
        })
      : new InMemoryBackend(),
    dir: ctx.paths.memory,
    logger,
    env: ctx.env,
    gitScopes: bin !== undefined,
  });
  memory.register(mcp);
  // A cloud that keeps the memory (its ADR-0015) has it all: the node keeps none of its own then.
  const cloudMemory = new CloudMemory({
    on: () => node.cloudCan(MEMORY_CLOUD),
    online: () => node.connection.online,
    accountId: () => credentials.accountId,
    forward: forwardThrough(node.connection),
    path: join(ctx.paths.memory, "cloud-saves.json"),
    logger,
  });
  node.announce(MEMORY_CLOUD);
  mcp.rememberInCloud(cloudMemory);
  node.onWelcome(() => {
    cloudMemory
      .flush()
      .catch((error: Error) =>
        logger.warn("could not send the memories that waited", { error: error.message }),
      );
  });
  memory.rememberReports(mcp, () => !cloudMemory.on);
  registerNodeTools(mcp, node);
  mcp.start();

  const secrets = new SecretStore(ctx.paths.secrets, warnExposed(logger));
  const commands = new McpCommands(ctx.paths.mcpCommands);
  const claudeBin = () =>
    ctx.config.claude ?? node.detection.clis.find((c) => c.name === "claude" && c.installed)?.path;
  const cliServers = new CliServers({ bin: claudeBin, env: childEnv(ctx.env), logger });
  const sources = new SettingSources(ctx.paths.sources);
  // Known before anything may start.
  node.noteCeiling(await new Ceilings(ctx.paths.ceilings).get());
  const resources = new Resources(undefined, () => freeNow(ctx.paths.home));
  const supervisor = new Supervisor({
    path: ctx.paths.owned,
    limit: (kind) =>
      ({
        session: node.settings.limits.maxSessions,
        turn: node.settings.limits.maxTurns,
        extraction: node.settings.limits.maxExtractions,
      })[kind],
    resources,
    clock,
    logger,
  });
  supervisor.onChange(() => node.recount());
  const turnsDir = join(ctx.paths.run, "agents");
  const nanobotsDir = join(ctx.paths.run, "nanobots");
  // Nobody reads what the turns and NanoBots of a node that died still say.
  const [ofTurn, ofNanobot] = [turnOf(turnsDir), turnOf(nanobotsDir)];
  await supervisor.reconcile((args) => ofTurn(args) || ofNanobot(args));
  await rm(nanobotsDir, { recursive: true, force: true });
  node.announce("nanobots");
  let outside: string | undefined;
  node.onWelcome((welcome) => {
    outside = welcome.address;
  });
  // An agent's conversation summed up for the cloud, by a small model as a NanoBot runs.
  const summariesDir = join(ctx.paths.run, "summaries");
  await rm(summariesDir, { recursive: true, force: true });
  const summaries = new Summaries({
    node,
    supervisor,
    clock,
    runDir: summariesDir,
    claudeBin,
    env: ctx.env,
    logger,
  });
  node.announce(MEMORY_SUMMARIZE);
  const nanobots = new Nanobots({
    node,
    supervisor,
    clock,
    runDir: nanobotsDir,
    claudeBin,
    tools: new RunTools({
      mcp,
      cloud: cloudEndpoint(credentials.cloud).http,
      version: VERSION,
      logger,
      outside: () => outside,
    }),
    // A NanoBot's run as its agent has what that agent's turns have, in a conversation of its own.
    agents: {
      mcp,
      secrets,
      commands,
      cliServers,
      accountId: credentials.accountId,
      nodeId: credentials.nodeId,
    },
    env: ctx.env,
    logger,
  });
  node.announce("nanobots.services");
  node.announce("nanobots.agent", () => nanobots.runsAgents);
  node.announce("nanobots.web", () => nanobots.searchesWeb);
  const ran = new RanTurns(ctx.paths.ranTurns, logger);
  // The cloud lets a turn wait only for a node that can say whether it ran here.
  if (await ran.load()) node.announce("turn.once");
  const turns = new Turns({
    node,
    ran,
    mcp,
    secrets,
    commands,
    cliServers,
    agentsDir: ctx.paths.agents,
    conversationsDir: ctx.paths.conversations,
    runDir: turnsDir,
    supervisor,
    clock,
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    sources,
    // The turn fences it as data in its input itself.
    memory: async (identity, query) =>
      cloudMemory.on ? undefined : memory.context(identity, query, undefined, false),
    cloudMemory,
    logger,
    env: ctx.env,
  });

  node.announce("repo");
  const repositories = new Repositories({ node, env: ctx.env, logger });

  const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
  tmux.onSilence = (silent) =>
    silent
      ? logger.warn("tmux does not answer: what is asked of it fails until it does")
      : logger.info("tmux answers again");
  const sessions = new Sessions({
    node,
    mcp,
    cloudMemory,
    tmux,
    secrets,
    commands,
    cliServers,
    sessionsDir: ctx.paths.sessions,
    supervisor,
    clock,
    closed: new ClosedSessions(ctx.paths.closedSessions),
    permissions: new PermissionPolicy(ctx.paths.permissions),
    assistantAnswers: new AssistantAnswers(ctx.paths.assistantAnswers),
    sources,
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    hookCommand: selfCommand("hook"),
    proxyCommand: selfCommand("mcp-proxy"),
    onFolder: (folder) => void repositories.seen(folder),
    logger,
    env: ctx.env,
  });
  const meter = new Meter(clock, () => ({
    sessionsByState: sessions.byState(),
    queue: {
      operator: supervisor.waiting("operator"),
      agent: supervisor.waiting("agent"),
      schedule: supervisor.waiting("schedule"),
      background: supervisor.waiting("background"),
    },
    pressure: [
      ...resources.shortages,
      ...(tmux.silent ? (["tmux"] as const) : []),
      ...(resources.diskFull ? (["disk"] as const) : []),
    ],
  }));
  supervisor.onChange(() => meter.watch(supervisor.running > 0));
  node.describe(async () => {
    await resources.refresh();
    return meter.read();
  });
  const consent = new TerminalInputConsent(ctx.paths.terminal);
  // Known from the start, so the web opens a terminal read-only when typing is off.
  node.noteTerminalInput(await consent.allowed());
  const stopReporting = await reportLocal(node, ctx, clock, logger);
  node.announce("cli_servers");
  const stopServers = reportCliServers(node, commands, cliServers, ctx, clock);
  const terminals = new Terminals({
    node,
    tmux,
    sessions,
    dir: ctx.paths.run,
    input: consent,
    logger,
  });
  // Sessions outlive the node: running ones are taken back, vanished ones reported ended.
  await sessions.restore();
  await terminals.reset();

  return async () => {
    stopReporting();
    stopServers();
    await terminals.closeAll();
    await sessions.detach();
    summaries.close();
    await Promise.all([turns.stopAll(), nanobots.stopAll()]);
    clock.stop();
    mcp.stop();
    memory.close();
  };
}
