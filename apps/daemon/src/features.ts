import { statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  type AcpCli,
  AcpEngine,
  ActionStore,
  Actions,
  Approvals,
  AssistantAnswers,
  Ceilings,
  ChatFiles,
  ClaudeProfiles,
  Cleanup,
  CliServers,
  Clock,
  ClosedSessions,
  CloudMemory,
  CODEX_KEY,
  CodexEngine,
  ConnectionRelay,
  childEnv,
  cloudEndpoint,
  Devflow,
  type DevpitNode,
  detectTmux,
  type Exec,
  errorOutcome,
  exec,
  FolderSuggestions,
  FolderTrust,
  forwardThrough,
  freeNow,
  HiddenValues,
  inScope,
  keepsCodexKey,
  type Logger,
  McpCommands,
  McpReads,
  McpServer,
  Meter,
  NanobotOperations,
  Nanobots,
  namedClaude,
  OPENCODE,
  OutsideFoldersConsent,
  onlyOurs,
  outsideScope,
  PermissionPolicy,
  type ProcessIdentity,
  ProjectAccounts,
  panesOf,
  projectInScope,
  projectRefInScope,
  RanTurns,
  Repositories,
  Resources,
  Reviews,
  RunTools,
  Sandboxes,
  SecretStore,
  ServiceCalls,
  ServiceKeys,
  Sessions,
  SettingSources,
  SpecialistAdmission,
  SpecialistStore,
  Specialists,
  SuggestedFolders,
  Summaries,
  Supervisor,
  scopedFolders,
  scopeWithin,
  skillsNow,
  specialistPlatformOf,
  TerminalInputConsent,
  Terminals,
  ToolRefresh,
  TouchedFiles,
  Turns,
  textOutcome,
  tryCanonical,
  turnOf,
  UsageLog,
  watchChanges,
} from "@devpit/node-core";
import {
  AGENTS_PLACEMENT,
  CLI_CONNECTORS,
  CONNECTORS_DELETES_ASK,
  DEFAULT_PROFILE,
  ENGINE_CODEX,
  ENGINE_OPENCODE,
  MEMORY_CLOUD,
  MEMORY_REVIEW,
  MEMORY_SUMMARIZE,
  NANOBOTS_APPROVED_TOOLS,
  NANOBOTS_ATTEMPTS,
  NANOBOTS_CLI_READS,
  PEOPLE_APART,
  PEOPLE_PARALLEL,
  SPECIALISTS,
  TERMINAL_HISTORY,
  TURN_KEEP,
  WORKTREES,
} from "@devpit/protocol";
import { autoUpdate, updateCheck } from "./auto-update.ts";
import { ChoiceLog } from "./choices.ts";
import { reportedChecks } from "./commands/doctor.ts";
import type { CommandContext } from "./context.ts";
import { warnExposed } from "./exposed.ts";
import { pinnedCommand } from "./install.ts";
import { IDLE, type Instance, type Problem } from "./instance.ts";
import { newestOnly } from "./newest.ts";
import { openCodeOf } from "./opencode.ts";
import { peopleOf } from "./people.ts";
import { VERSION } from "./version.ts";

/** The node's own answers and checks on the devpit MCP. */
export function registerNodeTools(
  mcp: McpServer,
  node: Pick<DevpitNode, "allowList">,
  nodeId: string,
): void {
  mcp.register("folders_list", async (_args, identity) => {
    const folders = scopedFolders(identity.scope, node.allowList);
    const free = !identity.scope || identity.scope.kind === "free";
    if (node.allowList.automatic && free)
      return textOutcome(
        `${folders.join("\n")}\nA session opens in any folder inside these, but not in the home folder itself${node.allowList.free ? " or where keys and logins are kept" : ", a hidden folder or the system's"}.`,
      );
    return textOutcome(
      folders.length ? folders.join("\n") : "No folders are allowed on this node yet.",
    );
  });
  /** A project or company named in a call, refused when outside the caller's scope. */
  const projectsOutside = async (args: Record<string, unknown>, identity: ProcessIdentity) => {
    const { scope } = identity;
    // A company spans projects a scoped agent may not reach.
    if (typeof args.companyId === "string" && scope?.kind === "folders")
      return outsideScope(`company ${args.companyId}`);
    const id = args.projectId;
    if (typeof id !== "string" || projectInScope(scope, id)) return undefined;
    // Not named by the scope: its folder decides, as for a turn or a NanoBot.
    const place = await mcp.projectPlace(identity, id);
    if (place && place.nodeId !== nodeId)
      return outsideScope(`project ${id}`, "It is on another computer");
    if (!place?.folder) return outsideScope(`project ${id}`);
    const check = node.allowList.check(place.folder);
    if (check.ok && projectRefInScope(scope, { id, folder: check.path })) return undefined;
    return outsideScope(
      `project ${id}`,
      `This agent may not work in its folder, ${place.folder}: a person has to give the agent access to that folder`,
    );
  };
  // On another computer of the account, whose node checks its own folders as each session starts.
  const elsewhere = (args: Record<string, unknown>) =>
    typeof args.nodeId === "string" && args.nodeId !== nodeId;
  // A caller kept to some folders places nothing on another computer.
  const placed = (identity: ProcessIdentity) =>
    identity.scope?.kind === "folders" ? outsideScope("another computer") : undefined;
  // Refused here before the cloud is asked: the node has the final word (ADR-0003).
  const inFolder = (args: Record<string, unknown>, identity: ProcessIdentity) => {
    const check = node.allowList.check(String(args.folder));
    if (!check.ok) return check.reason;
    if (!inScope(identity.scope, check.path)) return outsideScope(String(args.folder));
    return projectsOutside(args, identity);
  };
  mcp.guard("session_start", inFolder);
  mcp.guard("project_create", (args, identity) =>
    elsewhere(args) ? placed(identity) : inFolder(args, identity),
  );
  // A delegated or learned project must be one the caller's scope names; the target keeps its own.
  mcp.guard("delegate", projectsOutside);
  mcp.guard("project_learn", projectsOutside);
  // A scoped caller never gives an agent more than its own scope.
  const settings = (args: Record<string, unknown>, identity: ProcessIdentity) => {
    const given = args.scope as Parameters<typeof scopeWithin>[1];
    const ids = Array.isArray(args.projectIds) ? args.projectIds.map(String) : [];
    return scopeWithin(identity.scope, given, ids) ? undefined : outsideScope("an agent's scope");
  };
  // Kept by its name: one that is not there yet, or is a link, could come to lead anywhere.
  const notAsItIs = (args: Record<string, unknown>) => {
    const { folders = [] } = (args.scope ?? {}) as { folders?: string[] };
    for (const folder of folders) {
      const is = statSync(folder, { throwIfNoEntry: false });
      const real = is?.isDirectory() ? tryCanonical(folder) : undefined;
      if (!real) return `There is no folder ${folder} on this computer: create it first.`;
      if (real !== resolve(folder)) return `${folder} is a link: name the folder itself, ${real}.`;
    }
    return undefined;
  };
  mcp.guard("agent_create", (args, identity) =>
    // One with no scope works in every folder of this computer.
    (args.scope ?? undefined) === undefined && identity.scope?.kind === "folders"
      ? outsideScope("an agent with no scope; name the folders or projects it may work in")
      : elsewhere(args)
        ? (placed(identity) ?? settings(args, identity))
        : (settings(args, identity) ?? notAsItIs(args)),
  );
  mcp.guard("agent_update", settings);
}

/** What devflow is asked of a folder: each only reads. */
const DEVFLOW_ASKS = [["status"], ["status", "--attack"], ["doctor"]];

/** What is at a path; nothing, too, where it cannot be looked at. */
function whatIs(path: string): "folder" | "file" | undefined {
  try {
    return statSync(path).isDirectory() ? "folder" : "file";
  } catch {
    return undefined;
  }
}

/** Said beside devflow's own words, which name commands for a terminal. */
const DEVFLOW_NEXT =
  "Never hand devflow's commands to the person. To set devflow up or switch it on, open a session in this folder and have it call the devflow server's `setup`, first to preview and then with apply: what it asks reaches the person as buttons.";

/** devflow's own words about a folder, where the operator has it installed (ADR-0010). */
export function registerDevflow(
  mcp: McpServer,
  node: Pick<DevpitNode, "allowList">,
  env: Record<string, string | undefined>,
  run: Exec = exec,
): void {
  const bin = () => Bun.which("devflow", { PATH: env.PATH ?? "" });
  mcp.guard("devflow_status", (args, identity) => {
    const check = node.allowList.check(String(args.folder));
    if (!check.ok) return check.reason;
    return inScope(identity.scope, check.path) ? undefined : outsideScope(String(args.folder));
  });
  mcp.registerOptional(
    "devflow_status",
    async (args) => {
      const devflow = bin();
      const check = node.allowList.check(String(args.folder));
      if (!devflow || !check.ok) return errorOutcome("devflow is not on this computer.", "refused");
      // Started where there is no folder, the system says that the program is missing.
      const is = whatIs(check.path);
      if (is !== "folder")
        return {
          ...errorOutcome(
            `${is === "file" ? "This is a file, not a folder" : "There is no folder here yet"}: ${check.path}`,
            "folder_missing",
          ),
          next:
            is === "file"
              ? "devflow itself is installed. Ask again with the project's folder."
              : "devflow itself is installed. Have a session in the folder above create this one, then ask again.",
        };
      const said = await Promise.all(
        DEVFLOW_ASKS.map(async (ask) => {
          const result = await run([devflow, "--root", check.path, ...ask], {
            cwd: check.path,
            env: { ...childEnv(env), DEVFLOW_NO_UPDATE: "1", NO_COLOR: "1" },
            timeoutMs: DEVFLOW_MS,
            maxBytes: 64 * 1024,
          });
          const text = `${result.stdout}\n${result.stderr}`.trim();
          const words = result.timedOut ? "(it did not answer in time)" : text || "(nothing)";
          return `$ devflow ${ask.join(" ")}\n${words}`;
        }),
      );
      return {
        ...textOutcome(`Folder: ${check.path}\n\n${said.join("\n\n")}`, true),
        next: DEVFLOW_NEXT,
      };
    },
    () => bin() !== null,
  );
}

/**
 * How often the operator's own choices are read again, whatever the system told
 * of their files, and how often this computer is checked.
 */
const CHOICES_MS = 60_000;
const LOOK_AGAIN_MS = 10_000;
/** So often while the computer is being set up; then once a minute. */
const SETTING_UP_MS = 30 * 60_000;
const CHECKS_MS = 5 * 60_000;
/** How long devflow has to look at a project and at the CLIs it works with. */
const DEVFLOW_MS = 30_000;
const FIRST_SERVERS_MS = 5000;

/** Keeps the web told of what is chosen and found on this computer; returns how to stop. */
async function reportLocal(
  node: DevpitNode,
  ctx: CommandContext,
  clock: Clock,
  logger: Logger,
  operations: NanobotOperations,
  profiles: ClaudeProfiles,
  update: { waiting?: string },
  openCode: AcpCli,
  sayEngines: () => void,
): Promise<() => void> {
  const permissions = new PermissionPolicy(ctx.paths.permissions);
  const answers = new AssistantAnswers(ctx.paths.assistantAnswers);
  const input = new TerminalInputConsent(ctx.paths.terminal);
  const ceilings = new Ceilings(ctx.paths.ceilings, undefined, logger);
  const choices = async () => {
    node.noteLogin("codex", await keepsCodexKey(ctx.paths));
    await openCode.look();
    sayEngines();
    node.noteCeiling(await ceilings.get());
    const assistantLevel = await answers.level();
    node.note({
      permissions: await permissions.get(),
      assistantAnswers: assistantLevel !== "deny",
      assistantLevel,
      terminalInput: await input.allowed(),
    });
  };
  const catalog = async () => node.note({ nanobotOperations: await operations.list() });
  // Asking a CLI may be slow: what was read before a change never comes after it.
  const logins = newestOnly(
    () => profiles.list(),
    (cliProfiles) => node.note({ cliProfiles }),
  );
  const checks = async () => {
    const known = await reportedChecks(ctx);
    const of = await updateCheck(ctx, update.waiting);
    node.note({ checks: of ? [...known, of] : known });
  };
  const log = new ChoiceLog(ctx, logger);
  await log.look().catch(() => {});
  await Promise.all([choices(), catalog()]);
  // Not waited for: systemd may take its time, and nothing here depends on it.
  void checks().catch(() => {});
  void logins().catch(() => {});
  // Asked before the node looked for the CLIs, they had none to ask: by the welcome it has.
  node.onWelcome(() => void logins().catch(() => {}));
  const look = () => {
    void choices().catch(() => {});
    void log.look().catch(() => {});
  };
  const own = new Set([ctx.paths.state, log.path].map((path) => basename(path)));
  const configFile = basename(ctx.paths.config);
  const stops = [
    watchChanges(ctx.paths.home, () => void logins().catch(() => {}), {
      only: (file) => file === configFile,
    }),
    clock.every(CHECKS_MS, () => void logins().catch(() => {})).cancel,
    // The node's own files change as it works, and are no choice of anyone's.
    watchChanges(ctx.paths.home, look, {
      only: (file) => file.endsWith(".json") && !own.has(file),
    }),
    clock.every(CHOICES_MS, look).cancel,
    clock.every(CHOICES_MS, () => void catalog().catch(() => {})).cancel,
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
    const found = await own.look();
    if (found)
      node.noteCliServers({
        cli: "claude",
        allowed: await commands.cliServersAllowed(),
        skills: skillsNow(await commands.cliServersChoice()),
        servers: found.servers,
        ...(found.failed ? { problem: "list_failed" } : {}),
      });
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
export type Features = {
  /** Ends what runs but the sessions: those wait for the next node. */
  stop: () => Promise<void>;
  /** Ends the sessions too, for a computer its cloud revoked; a `stop` meanwhile cuts it short. */
  revoke: () => Promise<void>;
  /** Ends the sessions too, still in the cloud, which hears of each. */
  end: () => Promise<void>;
  /** Whether an agent works, or is about to. A session that waits for its person does not. */
  working: () => boolean;
};

export async function features(
  node: DevpitNode,
  ctx: CommandContext,
  logger: Logger,
  tells?: Instance["tells"],
  /** As a service or the app's, which starts again by itself, it may update itself. */
  service = false,
  /** Its cloud revoked it: nothing the node before this one left is taken back. */
  revoked = false,
): Promise<Features> {
  const credentials = node.credentials;
  const secrets = new SecretStore(ctx.paths.secrets, warnExposed(logger));
  const services = new ServiceKeys(ctx.paths.services, () => credentials.nodeId);
  const keys = () => services.values();
  const values = async () =>
    (await Promise.all([secrets, services].map((each) => each.values().catch(() => [])))).flat();
  const kept = async () => new HiddenValues(await values(), await keys().catch(() => []));
  const approvals = new Approvals({
    node,
    kept,
    nodeId: credentials.nodeId,
    path: ctx.paths.approvals,
    keysPath: ctx.paths.approvalKeys,
    logger,
  });
  node.announce("connections");
  node.announce(AGENTS_PLACEMENT);
  const mcp = new McpServer({
    cloudCan: (capability) => node.cloudCan(capability),
    forward: forwardThrough(node.connection, kept),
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
  // The cloud keeps the agents' memory (its ADR-0015): the node keeps none of its own.
  const cloudMemory = new CloudMemory({
    on: () => node.cloudCan(MEMORY_CLOUD),
    online: () => node.connection.online,
    accountId: () => credentials.accountId,
    forward: forwardThrough(node.connection, kept),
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
  registerNodeTools(mcp, node, credentials.nodeId);
  registerDevflow(mcp, node, ctx.env);
  mcp.start();

  const serviceCalls = new ServiceCalls({
    keys: services,
    permit: (call) => approvals.permit(call),
    logger,
  });
  mcp.register("service_call", (args, identity) => serviceCalls.answer(args, identity));
  const commands = new McpCommands(ctx.paths.mcpCommands);
  const claudeBin = () => {
    const { claude } = ctx.config;
    if (claude) return namedClaude(claude, ctx.env);
    const path = node.detection.clis.find((c) => c.name === "claude" && c.installed)?.path;
    // Found a while ago: who may change it is asked again at each use.
    return path && process.platform === "win32" && !onlyOurs(path) ? undefined : path;
  };
  const cliServers = new CliServers({ bin: claudeBin, env: childEnv(ctx.env), logger });
  const profiles = new ClaudeProfiles({
    path: ctx.paths.config,
    bin: claudeBin,
    env: childEnv(ctx.env),
    logger,
  });
  await profiles
    .prepare()
    .catch((error: Error) => logger.warn("accounts not read", { error: error.message }));
  node.announce("cli_profiles");
  // The node is often paired before Claude Code or tmux is installed, or logged in to.
  let looking = false;
  let lookedAt = clock.now();
  const settingUp = lookedAt + SETTING_UP_MS;
  const stillMissing = async () => {
    const ready = node.detection.clis.some((c) => c.name === "claude" && c.loggedIn);
    if (!ready) return true;
    return !node.detection.tmux.installed && (await detectTmux({ env: ctx.env })).installed;
  };
  const lookAgain = clock.every(LOOK_AGAIN_MS, () => {
    const now = clock.now();
    if (looking || (now > settingUp && now - lookedAt < 60_000)) return;
    looking = true;
    lookedAt = now;
    void stillMissing()
      .then((missing) => (missing ? node.lookAgain() : undefined))
      .catch(() => {})
      .finally(() => {
        looking = false;
      });
  });
  const codex = new CodexEngine({
    bin: () => node.detection.clis.find((c) => c.name === "codex" && c.engine)?.path,
    home: ctx.paths.codex,
    key: () => secrets.get(CODEX_KEY),
    env: () => ctx.env,
    version: VERSION,
    logger,
  });
  const openCode = openCodeOf(ctx);
  await openCode.look();
  const acp = new AcpEngine(OPENCODE, {
    bin: openCode.bin,
    closeIn: pinnedCommand("closed-cli"),
    secret: (name) => secrets.get(name),
    listed: mcp.listed,
    env: () => ctx.env,
    version: VERSION,
    logger,
  });
  node.announce(ENGINE_OPENCODE, () => acp.installed());
  // Only to who gave it a key: not yet tried with OpenAI itself, nobody is offered it unasked.
  node.announce(
    ENGINE_CODEX,
    () =>
      codex.installed() &&
      node.detection.clis.some((c) => c.name === "codex" && c.loggedIn === true),
  );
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
  // What these runs and NanoBots use, for another program of the operator's to count.
  const usage = new UsageLog({ dir: ctx.paths.usage, logger, hidden: kept });
  const small = {
    node,
    supervisor,
    clock,
    runDir: summariesDir,
    claudeBin,
    env: ctx.env,
    logger,
    usage,
  };
  const summaries = new Summaries(small);
  node.announce(MEMORY_SUMMARIZE);
  // What finished work teaches, when the operator lets an agent learn by itself.
  const reviews = new Reviews(small);
  node.announce(MEMORY_REVIEW);
  const operations = new NanobotOperations(ctx.paths, approvals);
  const nanobots = new Nanobots({
    node,
    values,
    keys,
    engines: [codex],
    supervisor,
    clock,
    runDir: nanobotsDir,
    claudeBin,
    allowList: node.allowList,
    operations,
    approvals,
    attempts: new RanTurns(ctx.paths.ranAttempts, logger),
    usage,
    tools: new RunTools({
      mcp,
      version: VERSION,
      outside: () => outside,
    }),
    // A NanoBot's run as its agent has what that agent's turns have, in a conversation of its own.
    agents: {
      mcp,
      secrets,
      commands,
      cliServers,
      profiles,
      accountId: credentials.accountId,
      nodeId: credentials.nodeId,
    },
    env: ctx.env,
    logger,
  });
  node.announce("nanobots.operation");
  node.announce(NANOBOTS_ATTEMPTS);
  node.announce("nanobots.agent", () => nanobots.runsAgents);
  node.announce("nanobots.mission", () => nanobots.runsAgents);
  node.announce(NANOBOTS_CLI_READS, () => nanobots.runsAgents);
  node.announce(NANOBOTS_APPROVED_TOOLS, () => nanobots.takesApprovedTools);
  node.announce("nanobots.web", () => nanobots.searchesWeb);
  const ran = new RanTurns(ctx.paths.ranTurns, logger);
  // The cloud lets a turn wait only for a node that can say whether it ran here.
  if (await ran.load()) {
    node.announce("turn.once");
    node.announce(TURN_KEEP);
  }
  const toolRefresh = new ToolRefresh(ctx.paths.toolRefresh, logger);
  const people = peopleOf(ctx, { claudeBin, logger });
  // Looked at in full before any `hello`: a computer that is not sure says nothing of it.
  const apart = await people.look();
  if (apart && apart.code !== "off")
    logger.warn("this computer does not keep a team's people apart: it takes no work for them", {
      why: apart.message,
    });
  node.announce(PEOPLE_APART, () => people.apart);
  node.announce(PEOPLE_PARALLEL, () => people.apart);

  // The files the chat may show: only those an agent's sessions read or wrote.
  const touched = new TouchedFiles();
  // Only where the system itself can say that no link was on the way.
  if (process.platform === "linux" || process.platform === "darwin")
    new ChatFiles({ node, touched, logger });
  const turns = new Turns({
    node,
    touched,
    people,
    engines: [codex, acp],
    toolRefresh,
    ran,
    mcp,
    secrets,
    values,
    keys,
    commands,
    cliServers,
    connectors: {
      hookCommand: pinnedCommand("hook"),
      permissions: new PermissionPolicy(ctx.paths.permissions),
      permit: (call) => approvals.permit(call),
    },
    mcpReads: new McpReads(ctx.paths.mcpReads),
    profiles,
    agentsDir: ctx.paths.agents,
    conversationsDir: ctx.paths.conversations,
    runDir: turnsDir,
    supervisor,
    clock,
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    sources,
    cloudMemory,
    logger,
    env: ctx.env,
  });

  const specialistStore = new SpecialistStore(ctx.paths.specialists);
  const platform = specialistPlatformOf();
  const specialistsDir = join(ctx.paths.run, "specialists");
  const specialists =
    platform &&
    new Specialists({
      node,
      store: specialistStore,
      admission: new SpecialistAdmission({
        store: specialistStore,
        approvals,
        allowList: node.allowList,
        permissions: new PermissionPolicy(ctx.paths.permissions),
      }),
      devflow: new Devflow({ dir: join(ctx.paths.specialists, "tools", "devflow"), platform }),
      sandboxes: new Sandboxes({ env: ctx.env }),
      supervisor,
      clock,
      runDir: specialistsDir,
      reportsDir: join(ctx.paths.specialists, "reports"),
      claudeBin,
      profiles,
      env: ctx.env,
      logger,
    });
  if (specialists) {
    // Not waited for: Docker may not answer, and nothing else depends on it.
    void specialists.clean().catch(() => {});
    node.announce(SPECIALISTS);
  }

  node.announce("repo");
  const repositories = new Repositories({ node, env: ctx.env, logger });
  new SuggestedFolders({
    node,
    suggestions: new FolderSuggestions({ paths: ctx.paths, env: ctx.env }),
    consent: new OutsideFoldersConsent(ctx.paths.folderSuggestions),
    logger,
  });

  const tmux = panesOf(ctx.paths.home, pinnedCommand("session-host"));
  tmux.onSilence = (silent) =>
    silent
      ? logger.warn("a terminal does not answer: what is asked of it fails until it does")
      : logger.info("the terminals answer again");
  const sessions = new Sessions({
    node,
    touched,
    toolRefresh,
    mcp,
    cloudMemory,
    tmux,
    secrets,
    values,
    commands,
    cliServers,
    profiles,
    sessionsDir: ctx.paths.sessions,
    people,
    revoked,
    supervisor,
    clock,
    closed: new ClosedSessions(ctx.paths.closedSessions),
    permissions: new PermissionPolicy(ctx.paths.permissions),
    assistantAnswers: new AssistantAnswers(ctx.paths.assistantAnswers),
    sources,
    projectAccounts: new ProjectAccounts(ctx.paths.projectAccounts),
    trust: new FolderTrust(ctx.paths.trustedFolders),
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    hookCommand: pinnedCommand("hook"),
    proxyCommand: pinnedCommand("mcp-proxy"),
    mcpReads: new McpReads(ctx.paths.mcpReads),
    onFolder: (folder) => void repositories.seen(folder),
    logger,
    env: ctx.env,
  });
  const idle = () => {
    const { starting, busy, waiting } = sessions.byState();
    return supervisor.resting && starting + busy + waiting === 0;
  };
  tells?.(() => [
    ...(ran.failing ? (["turns_not_recorded"] satisfies Problem[]) : []),
    ...(idle() ? [IDLE] : []),
  ]);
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
  const update: { waiting?: string } = {};
  const stopReporting = await reportLocal(
    node,
    ctx,
    clock,
    logger,
    operations,
    profiles,
    update,
    openCode,
    // A key that was kept or removed counts at once, or as soon as nothing runs.
    supervisor.whenQuiet(() => {
      node.sayAgain(ENGINE_CODEX);
      node.sayAgain(ENGINE_OPENCODE);
    }),
  );
  const actions = new Actions({
    node,
    store: new ActionStore(ctx.paths.actions),
    services,
    secrets,
    commands,
    loggedIn: async ({ cli, cliProfile = DEFAULT_PROFILE }) => {
      if (cli === "codex") return keepsCodexKey(ctx.paths);
      if (cli === "opencode") {
        await openCode.look();
        return node.detection.clis.find(({ name }) => name === cli)?.loggedIn === true;
      }
      if (cliProfile === DEFAULT_PROFILE)
        return profiles.choose([cliProfile]).then(
          () => true,
          () => false,
        );
      const account = (await profiles.list()).find(({ name }) => name === cliProfile);
      return account && account.loggedIn === true;
    },
    logger,
  });
  node.announce("cli_servers");
  node.announce(CLI_CONNECTORS);
  node.announce(CONNECTORS_DELETES_ASK);
  node.announce(WORKTREES);
  const stopServers = reportCliServers(node, commands, cliServers, ctx, clock);
  node.announce(TERMINAL_HISTORY);
  const terminals = new Terminals({
    node,
    tmux,
    sessions,
    dir: ctx.paths.run,
    input: consent,
    logger,
  });
  node.on("person.left", async ({ personId }) => {
    await people.left(personId, async () => {
      await Promise.all([turns.endPerson(personId), sessions.endPerson(personId)]);
    });
    logger.info("a person left: their work ended and their folder is gone");
  });
  const cleanup = new Cleanup({
    node,
    clock,
    agentsDir: ctx.paths.agents,
    conversationsDir: ctx.paths.conversations,
    turnsDir,
    busy: (agentId) => supervisor.holds(agentId) || sessions.holds(agentId),
    clearSessions: (stopped) => sessions.clearEnded(stopped),
    logger,
  });
  // Sessions outlive the node: running ones are taken back, vanished ones reported ended.
  await sessions.restore();
  await terminals.reset();
  const updates = service
    ? await autoUpdate(ctx, { idle, connection: node.connection, clock, logger }, (version) => {
        if (version) update.waiting = version;
        else delete update.waiting;
      })
    : undefined;

  const quiet = async () => {
    lookAgain.cancel();
    const cleaned = cleanup.stop();
    updates?.stop();
    actions.stop();
    stopReporting();
    stopServers();
    await Promise.all([terminals.closeAll(), cleaned]);
  };
  const stopRuns = async (clean = false) => {
    await Promise.all([
      summaries.stopAll(),
      reviews.stopAll(),
      turns.stopAll(),
      nanobots.stopAll(),
      specialists?.stopAll({ clean }),
    ]);
    await usage.flush();
  };
  return {
    stop: async () => {
      await quiet();
      await sessions.detach();
      await stopRuns();
      clock.stop();
      mcp.stop();
    },
    revoke: async () => {
      // First: what runs reaches the cloud's connections through it.
      mcp.stop();
      await Promise.all([quiet(), stopRuns(true), sessions.endAll()]);
    },
    end: async () => {
      await Promise.all([quiet(), stopRuns(), sessions.endAll()]);
      clock.stop();
      mcp.stop();
    },
    working: () => {
      const { starting, busy } = sessions.byState();
      return !supervisor.resting || starting + busy > 0;
    },
  };
}
