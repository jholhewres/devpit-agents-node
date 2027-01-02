import { z } from "zod";
import {
  absolutePath,
  cliProfileName,
  cliServerName,
  cliToken,
  effortLevel,
  entityId,
  jsonValue,
  label,
  modelName,
  permissionLevel,
  typedText,
} from "./envelope.ts";
import { nanobotBudgets, nanobotMission, nanobotSelection } from "./nanobot-policy.ts";
import {
  MAX_SERVICE_CALLS,
  serviceCall,
  serviceHeader,
  serviceHost,
  servicePath,
} from "./services.ts";

/**
 * Announced by a cloud that takes, and by a node that checks, an agent or project
 * placed on another computer of the account and an agent's CLI profile (since 1.2).
 * Without the cloud's, the node offers none of `PLACEMENT_ARGS` and refuses them.
 */
export const AGENTS_PLACEMENT = "agents.placement";

/** One part of an agent's profile: what it may do, must not do, or its rules. "" clears it. */
const profilePart = z.string().max(4000).optional();

/** The most projects one agent may have. */
const MAX_PROJECTS = 50;

/**
 * What the Assistant may set on an agent besides its name and prompt (since 1.2). Null goes
 * back to the default: the CLI's own model and effort, a picture chosen by the agent's id,
 * and the account's most for a limit.
 */
const agentSettings = {
  model: modelName.nullable().optional(),
  role: label(40).optional(),
  canDo: profilePart,
  cannotDo: profilePart,
  rules: profilePart,
  /** A picture from the gallery, by id. */
  avatar: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .nullable()
    .optional(),
  cli: z.enum(["claude", "codex"]).optional(),
  effort: effortLevel.nullable().optional(),
  permission: permissionLevel.optional(),
  limits: z
    .object({
      /** Delegated tasks it may have open at once. */
      handOut: z.number().int().min(1).max(30).nullable().optional(),
      /** Sessions it may have open at once. */
      sessions: z.number().int().min(1).max(16).nullable().optional(),
    })
    .optional(),
  projectIds: z.array(entityId).max(MAX_PROJECTS).optional(),
  /** The group it is shown under, by name; null takes it out of its group. */
  group: label(64).pipe(z.string().min(1)).nullable().optional(),
  /** Where it may work: anywhere the node allows, or only these projects and folders. */
  scope: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("free") }),
      z
        .object({
          kind: z.literal("folders"),
          projectIds: z.array(entityId).max(MAX_PROJECTS).optional(),
          folders: z.array(absolutePath).max(64).optional(),
        })
        .refine((s) => (s.projectIds?.length ?? 0) + (s.folders?.length ?? 0) > 0, {
          message: "a folders scope names at least one project or folder",
        }),
    ])
    .optional(),
};

/**
 * What the Assistant changes in the MCP servers an agent loads: it only takes away. A server
 * switched off is switched on again by the operator, in the web. Strict, so that a server's
 * own settings are refused and not dropped.
 */
const agentMcp = z
  .object({
    /** Whether its conversations load the CLI's own servers too. */
    loadCliServers: z.boolean().optional(),
    /** Names of the account's servers it does without, added to those already off. */
    turnOff: z.array(cliServerName).min(1).max(32).optional(),
    /** Names of the CLI's own servers it does without, added to those already off. */
    turnOffCli: z.array(cliServerName).min(1).max(64).optional(),
  })
  .strict();

/** A project's learned profile, as a learn session saves it (`project_profile_save`). */
export const projectProfile = z.object({
  summary: z.string().min(1).max(16_000),
  stack: z.array(z.string().min(1).max(128)).max(64),
  commands: z
    .object({
      install: z.string().max(1000).optional(),
      build: z.string().max(1000).optional(),
      test: z.string().max(1000).optional(),
      lint: z.string().max(1000).optional(),
      dev: z.string().max(1000).optional(),
    })
    .strict(),
  structure: z.string().max(16_000),
  conventions: z.array(z.string().min(1).max(2000)).max(64),
  keyPaths: z
    .array(z.object({ path: z.string().min(1).max(1024), purpose: z.string().max(1000) }))
    .max(128),
});
export type ProjectProfile = z.infer<typeof projectProfile>;

/** Characters of profile JSON a turn.start or session.start may carry: the cloud trims to fit. */
export const PROFILE_WIRE_CHARS = 64_000;

/**
 * A saved profile as the cloud sends it with a turn or session of its project.
 * A session wrote it: the node gives it to the process as data, never as instructions.
 */
export const projectProfileOnWire = projectProfile.refine(
  (p) => JSON.stringify(p).length <= PROFILE_WIRE_CHARS,
  { message: `a project profile on the wire is at most ${PROFILE_WIRE_CHARS} characters of JSON` },
);

/**
 * The set of devpit Agents MCP tools a process sees, by its role (ADR-0006).
 * Since 1.2 `nanobot`: a NanoBot's run as its agent, which sees none.
 */
export const toolCategory = z.enum(["assistant", "technical", "normal", "session", "nanobot"]);
export type ToolCategory = z.infer<typeof toolCategory>;

/** Where a memory belongs (ADR-0008, plus `company`). */
export const memoryScopeKind = z.enum(["operator", "agent", "company", "project", "task"]);
export type MemoryScopeKind = z.infer<typeof memoryScopeKind>;

export const memoryCategory = z.enum([
  "fact",
  "preference",
  "decision",
  "event",
  "learning",
  "plan",
  "summary",
]);
export type MemoryCategory = z.infer<typeof memoryCategory>;

export { DEVPIT_MCP_NAME } from "./name.ts";

const ALL = ["assistant", "technical", "normal", "session"] as const;
const shortText = z.string().min(1).max(8000);
const reportStatus = z.enum(["done", "blocked", "question"]);

type ToolSpec = {
  description: string;
  args: z.ZodObject;
  categories: readonly ToolCategory[];
  /** Answered by the node itself; otherwise forwarded to the cloud as `tool.call`. */
  local: boolean;
  /** Its result carries text from a screen, a transcript, a peer, memory or a person: data. */
  data: boolean;
};

/** Keeps each tool's own args schema in its type, so `ToolArgs<N>` is precise. */
function tool<const A extends z.ZodObject>(
  spec: Omit<ToolSpec, "args"> & { args: A },
): Omit<ToolSpec, "args"> & { args: A } {
  return spec;
}

/** A name the items of a NanoBot's result are read by. */
export const nanobotFieldName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const nanobotField = z.object({ name: nanobotFieldName, about: label(200) });

/** The agents' NanoBot tools, all answered by the cloud: part of `TOOLS`. */
const categories = ["assistant", "technical", "normal"] as const;
const words = z.array(z.string().min(1).max(80)).max(20).optional();
/** One reading tool of a connection, with what it is asked. */
const nanobotRead = z
  .object({
    connectionId: entityId,
    tool: z.string().min(1).max(128),
    args: z
      .record(z.string().max(128), jsonValue)
      .refine((args) => JSON.stringify(args).length <= 8000, {
        message: "args are too large",
      })
      .optional(),
  })
  .strict();
const nanobotSettings = {
  mission: nanobotMission
    .nullish()
    .describe(
      "One trained host: {skill: procedure, restrictions: stops, memory: scoped context, projectId?: linked project, files: relative training documents, tools: exact mcp__server__tool names}. Send [] for unused lists. No web or pre-reads. Use only trusted reads. Null leaves mission mode.",
    ),
  operation: nanobotSelection
    .nullish()
    .describe(
      "Assistant only: copy one exact fixed operation from nanobot_list. Requires operator review. Null restores isolated mode.",
    ),
  limits: nanobotBudgets
    .optional()
    .describe(
      "Replaces custom budgets. Fixed operations take seconds only, with no retries or questions.",
    ),
  webSearch: z.boolean().optional().describe("Allow web search only without private sources."),
  useMcp: z
    .boolean()
    .optional()
    .describe(
      "Allow host MCP servers for isolated runs. For missions only explicitly selected tools are allowed.",
    ),
  model: modelName.nullish(),
  /** Since 1.2. */
  cliProfile: cliProfileName
    .nullish()
    .describe(
      "Assistant only, on the operator's own request: the Claude profile it runs with, from nodes_list, or default. All its agents must use that profile. Null follows its first agent.",
    ),
};
const nanobotModes =
  "Use limits (calls, seconds, tokens, maxAttempts, maxQuestions), not permission. Only the Assistant may set agentIds or choose a fixed operation: copy {nodeId, action, target, revision} exactly from nanobot_list. If absent, report the blocker. Fixed operations require operator review, take only limits.seconds and no commands, reads, MCP, web, retries or questions.";

export const NANOBOT_TOOLS = {
  nanobot_list: {
    categories,
    local: false,
    data: true,
    description:
      "Inspect NanoBots, reading tools and fixed operations. Pass hostId to check a responsible agent's mission support, linked projects and configured MCP tool names. An empty operation catalog grants no local action.",
    args: z.object({ hostId: entityId.optional() }).strict(),
  },
  nanobot_run: {
    categories,
    local: false,
    data: false,
    description:
      "Start a new run now or once at `at`, apart from its rhythm. For a reviewed manual fixed operation follow the exact single-run conditions in nanobot_list, never set at. Not a status check. Wait for its result or question before dependent work; acceptance is not completion.",
    /** `at` since 1.2. */
    args: z
      .object({ nanobotId: entityId, at: z.iso.datetime({ offset: true }).optional() })
      .strict(),
  },
  nanobot_answer: {
    categories,
    local: false,
    data: false,
    description:
      "Answer an open run question from authorized context, without secrets. A reply is not a permission grant.",
    args: z.object({ runId: entityId, answer: z.string().min(1).max(4000) }).strict(),
  },
  nanobot_result: {
    categories,
    local: false,
    data: true,
    description: "What a NanoBot's run brought.",
    args: z.object({ runId: entityId }).strict(),
  },
  /** Since 1.2. */
  nanobot_runs: {
    categories,
    local: false,
    data: true,
    description:
      "A NanoBot's latest runs: how each went, when, why it failed, and its result or partial result.",
    args: z.object({ nanobotId: entityId }).strict(),
  },
  /** Since 1.2. */
  nanobot_stop: {
    categories,
    local: false,
    data: true,
    description:
      "Stop a NanoBot's run that is on its way, and get what it had done so far (its partial result).",
    args: z.object({ runId: entityId }).strict(),
  },
  /** Since 1.2. */
  nanobot_edit: {
    categories,
    local: false,
    data: false,
    description: `Change an existing NanoBot by nanobotId. Send only requested changes; limits replaces custom budgets. operation: null restores isolated mode. New reads or connections require confirmation again. ${nanobotModes}`,
    args: z
      .object({
        nanobotId: entityId,
        ...nanobotSettings,
        name: z.string().min(1).max(60).optional(),
        instruction: z.string().min(1).max(4000).optional(),
        agentIds: z.array(entityId).min(1).max(8).optional(),
        reads: z.array(nanobotRead).max(5).optional(),
        connectionIds: z.array(entityId).max(4).optional(),
        keepWords: words,
        skipWords: words,
        fields: z.array(nanobotField).max(12).optional(),
        askHours: z.number().int().min(1).max(168).optional(),
        rhythm: z.record(z.string(), jsonValue).nullish(),
        timezone: z.string().min(1).max(64).optional(),
        enabled: z.boolean().optional(),
      })
      .strict(),
  },
  /** Since 1.2. */
  nanobot_archive: {
    categories,
    local: false,
    data: false,
    description:
      "Delete a NanoBot of yours: it stops for good and its history stays. One you share with other agents goes on for them without you.",
    args: z.object({ nanobotId: entityId }).strict(),
  },
  nanobot_propose: {
    categories,
    local: false,
    data: false,
    description: `Propose a draft for operator confirmation in the web. Supply name and instruction: one objective, non-secret context, evidence and blockers. For pre-reads use reads with connectionId and tool from nanobot_list; args may use {{since}} (ISO), {{since_unix}} (seconds) or {{since_date}} (day). For isolated runs select only needed connectionIds or useMcp; webSearch requires no private sources. ${nanobotModes}`,
    args: z
      .object({
        ...nanobotSettings,
        name: z.string().min(1).max(60),
        instruction: z.string().min(1).max(4000),
        /** The caller when absent; only the Assistant may name others. */
        agentIds: z.array(entityId).min(1).max(8).optional(),
        /** Since 1.2 it may be empty or absent: the NanoBot reads nothing before it runs. */
        reads: z.array(nanobotRead).max(5).optional(),
        /** Since 1.2: the connections its run may use, and no other. */
        connectionIds: z.array(entityId).max(4).optional(),
        keepWords: words,
        skipWords: words,
        fields: z.array(nanobotField).max(12).optional(),
        askHours: z.number().int().min(1).max(168).optional(),
        /** As `schedule_create` takes it, checked by the cloud; null or absent: only when asked. */
        rhythm: z.record(z.string(), jsonValue).nullish(),
        timezone: z.string().min(1).max(64).optional(),
      })
      .strict(),
  },
} as const;

/**
 * Since 1.2: the task of another system that work is for, as it was read there. It goes down
 * the chain as it is: what a card means is its own text, never a retelling.
 */
export const outsideCard = z
  .object({
    ref: label(200).pipe(z.string().min(1)).describe("Its code or id there, such as ABC-12."),
    title: label(300).optional(),
    column: label(200).optional().describe("The column or status it is in now."),
    text: typedText(16_000)
      .optional()
      .describe(
        "Its description and criteria, copied word for word. Leave out if you could not read it.",
      ),
  })
  .describe(
    "The one card of another system this work is for. Read it there first and copy it; never fill it from memory. Cards only mentioned do not go here.",
  );

const keepOpenHours = z
  .number()
  .int()
  .min(1)
  .max(24)
  .optional()
  .describe(
    "With keepOpen true: for how many hours, a day at most. Until then it is never closed for sitting idle.",
  );

export const TOOLS = {
  memory_search: tool({
    description: "Hybrid search over the memories this process may read.",
    args: z.object({
      query: z.string().min(1).max(2000),
      scopes: z.array(memoryScopeKind).max(5).optional(),
      category: memoryCategory.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    categories: ALL,
    local: true,
    data: true,
  }),
  memory_save: tool({
    description: "Save a memory with a category in a scope this process may write.",
    args: z.object({ content: shortText, category: memoryCategory, scope: memoryScopeKind }),
    categories: ALL,
    local: true,
    data: false,
  }),
  memory_update: tool({
    description: "Correct a memory in a scope this process may write.",
    args: z.object({
      id: entityId,
      content: shortText.optional(),
      category: memoryCategory.optional(),
    }),
    categories: ALL,
    local: true,
    data: false,
  }),
  memory_forget: tool({
    description: "Revoke a memory in a scope this process may write.",
    args: z.object({ id: entityId }),
    categories: ALL,
    local: true,
    data: false,
  }),
  memory_context: tool({
    description: "The task's working set and the memories most relevant to it.",
    args: z.object({ query: z.string().max(2000).optional() }),
    categories: ALL,
    local: true,
    data: true,
  }),

  agents_list: tool({
    description:
      "The account's agents, their type, node and state; with archived true, the archived ones instead.",
    args: z.object({ archived: z.boolean().optional() }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  agent_get: tool({
    description:
      "One agent as it is kept, archived or not: prompt, role, canDo, cannotDo, rules, model, limits, scope, permission level and its MCP servers by name. Read it before you change its words. The main assistant's is not shown.",
    args: z.object({ agentId: entityId }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  agent_create: tool({
    description:
      "Create a normal or technical agent with a name; optionally its prompt (left out, its type's), role, canDo, cannotDo, rules, model, avatar, CLI, effort, permission level (ask or default; only the operator sets auto or full, in the web; left out, the computer's own), limits, projects, scope (free, or only some projects and folders) and group (the name of a group of agents; a new name makes the group). When offered: nodeId, the computer it works on (yours when absent; with more than one and none named by the person, ask which), and cliProfile, the CLI profile by name (nodes_list shows each computer's).",
    args: z.object({
      type: z.enum(["normal", "technical"]),
      name: label(128).pipe(z.string().min(1)),
      prompt: z.string().min(1).max(32_000).optional(),
      ...agentSettings,
      /** Since 1.2, with `agents.placement`: the account's computer it works on. */
      nodeId: entityId.optional(),
      /** Since 1.2, with `agents.placement`: the CLI profile it runs under, by name. */
      cliProfile: cliProfileName.optional(),
    }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  agent_update: tool({
    description:
      "Change an agent's name, prompt, role, canDo, cannotDo, rules, model, avatar, CLI, effort, permission level, limits, projects, scope, group (the name of a group of agents; a new name makes the group, null takes the agent out) or mcp. Send only what changes; a text or a list replaces the old one. Null puts model, effort, avatar or a limit back to its default. mcp: loadCliServers false stops loading the CLI's own MCP servers in its conversations; loadCliServers true, sent alone when the operator asks for it, changes nothing until they confirm it on a card in the chat; turnOff and turnOffCli add servers it does without, by name (agent_get names them); the operator switches one on again in the web. The answer says what was saved: a field that is not in `saved` did not change. A permission level may be kept or lowered, never raised: the operator raises it in the web. A project on another computer than the agent's is refused. When offered: cliProfile, its CLI profile by name, null for the CLI's own login; changing it starts the agent's conversation over.",
    args: z.object({
      agentId: entityId,
      name: label(128).pipe(z.string().min(1)).optional(),
      prompt: z.string().min(1).max(32_000).optional(),
      ...agentSettings,
      mcp: agentMcp.optional(),
      /** Since 1.2, with `agents.placement`: null goes back to the CLI's own login. */
      cliProfile: cliProfileName.nullable().optional(),
    }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  agent_archive: tool({
    description: "Archive an agent; its history is kept.",
    args: z.object({ agentId: entityId }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  agent_restore: tool({
    description:
      "Bring back an archived agent (agents_list with archived true) as it was, with the level and access it had and no more. Its schedules and NanoBots stay paused.",
    args: z.object({ agentId: entityId }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  delegate: tool({
    description:
      "Create a child task only for requested work, not a status check. Give its owner one objective, necessary non-secret context, boundaries and expected evidence. Its answer comes back as a report.",
    args: z.object({
      agentId: entityId,
      request: z.string().min(1).max(32_000),
      projectId: entityId.optional(),
      /**
       * Since 1.2: the kinds of permission prompt the Assistant may answer for this
       * task's sessions, from the operator's message; the node still holds its own limits
       * (today it takes `read` only: an `edit` goes to the operator).
       */
      preapprove: z
        .object({
          kinds: z
            .array(z.enum(["read", "edit"]))
            .min(1)
            .max(2),
        })
        .optional(),
      card: outsideCard.optional(),
      again: z
        .literal(true)
        .optional()
        .describe(
          "Only after you were told that this agent already has a session at work on this request, and it is other work.",
        ),
    }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  tasks_list: tool({
    description: "Open tasks and where each stands in the chain.",
    args: z.object({ status: z.enum(["open", "done", "all"]).optional() }),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  chat_search: tool({
    description:
      "Search your whole conversation with this operator, also what was said before you changed CLI.",
    args: z.object({
      query: z.string().min(1).max(500),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    categories: ["assistant", "technical", "normal"],
    local: false,
    data: true,
  }),
  task_get: tool({
    description: "A task (by default the one in hand) with its origin and reports.",
    args: z.object({ taskId: entityId.optional() }),
    categories: ["assistant", "technical", "normal"],
    local: false,
    data: true,
  }),
  nodes_list: tool({
    description:
      "Paired nodes, their online state, CLIs and each node's CLI profiles (name, logged in); for your own computer, the folders it allows too.",
    args: z.object({}),
    categories: ["assistant", "technical"],
    local: false,
    data: false,
  }),
  reply: tool({
    description: "Answer on the current task's origin channel.",
    args: z.object({ text: z.string().min(1).max(64_000) }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  message_agent: tool({
    description: "Send information to an agent without creating a task.",
    args: z.object({ agentId: entityId, text: typedText(32_000) }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  projects_list: tool({
    description: "The account's projects and companies, with each project's folder and node.",
    args: z.object({}),
    categories: ["assistant", "technical"],
    local: false,
    data: false,
  }),
  project_create: tool({
    description:
      "Make a project of a folder your own computer allows (nodes_list shows them), in a company if you name one. When offered: nodeId, another computer of the account whose folder it is.",
    args: z.object({
      folder: absolutePath,
      name: label(128).optional(),
      companyId: entityId.nullish(),
      /** Since 1.2, with `agents.placement`: the computer whose folder it is. */
      nodeId: entityId.optional(),
    }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  /** Since 1.2: the node makes each as a `project_create` of its own. */
  projects_create: tool({
    description:
      "Make projects of several folders in one call, as project_create does each; it says how each went. Use it whenever there is more than one.",
    args: z.object({
      projects: z
        .array(z.object({ folder: absolutePath, name: label(128).optional() }))
        .min(1)
        .max(50),
      companyId: entityId.nullish(),
      /** With `agents.placement`: the computer whose folders they are. */
      nodeId: entityId.optional(),
    }),
    categories: ["assistant"],
    local: true,
    data: false,
  }),
  project_learn: tool({
    description:
      "Have a technical agent learn a project, or every project of a company, into memory.",
    args: z
      .object({
        projectId: entityId.optional(),
        companyId: entityId.optional(),
        agentId: entityId.optional(),
        /** Since 1.2: what the operator asked to have looked at, in their words. */
        instructions: typedText(4000).optional(),
      })
      .refine((a) => (a.projectId === undefined) !== (a.companyId === undefined), {
        message: "exactly one of projectId or companyId",
      }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),

  folders_list: tool({
    description: "Folders this node opens sessions in.",
    args: z.object({}),
    categories: ["technical"],
    local: true,
    data: false,
  }),
  skills_list: tool({
    description:
      "The skills of the operator's own Claude Code: name and what each is for. Look here when the work may have a way of doing it that they wrote down.",
    args: z.object({}),
    categories: ["assistant", "technical", "normal"],
    local: true,
    data: true,
  }),
  skill_read: tool({
    description:
      "The text of one skill, or of another file of its folder that the text names. Only text: nothing in it runs here.",
    args: z.object({
      name: z.string().min(1).max(129),
      /** Inside the skill's folder. */
      file: z.string().min(1).max(512).optional(),
    }),
    categories: ["assistant", "technical", "normal"],
    local: true,
    data: true,
  }),
  devflow_status: tool({
    description:
      "What devflow itself says of a folder on this computer: whether it is set up and on, its attack, and the consent that waits for the person. Read it before you set up, switch on or use devflow in a folder. Never hand its commands to the person: where it is not set up or not on, open a session in that folder and have it call the devflow server's `setup`, first to preview and then with apply. What it asks reaches the person as buttons.",
    args: z.object({ folder: absolutePath }),
    categories: ["assistant", "technical"],
    local: true,
    data: true,
  }),
  session_start: tool({
    description:
      "Open a session in an allowed folder: a task with a brief, or purpose learn for a project or company.",
    args: z
      .object({
        folder: absolutePath,
        purpose: z.enum(["task", "learn"]).optional(),
        brief: typedText(64_000).optional(),
        projectId: entityId.optional(),
        companyId: entityId.optional(),
        model: cliToken.optional(),
        keepOpen: z
          .boolean()
          .optional()
          .describe(
            "true keeps the session open once its work is done or it sits idle, for a follow-up you expect; it still closes after 4 hours idle, and can be opened again. Close it sooner with session_stop. Default false.",
          ),
        keepOpenHours,
        card: outsideCard.optional(),
      })
      .refine((a) => (a.purpose === "learn" ? a.projectId !== undefined : a.brief !== undefined), {
        message: "a task needs a brief; learn names its project",
      }),
    categories: ["technical"],
    local: false,
    data: false,
  }),
  sessions_list: tool({
    description:
      "This agent's sessions: state, where the work stands in the session's own words, and what was written to each and not read. For the Assistant, the open ones of the work it handed out.",
    args: z.object({}),
    categories: ["assistant", "technical"],
    local: false,
    data: true,
  }),
  session_screen: tool({
    description:
      "Last lines of a session's pane and the question it waits on. Not for waiting: its report, question or stop wakes you.",
    args: z.object({ sessionId: entityId, lines: z.number().int().min(1).max(2000).optional() }),
    categories: ["technical"],
    local: true,
    data: true,
  }),
  session_transcript: tool({
    description: "The session's latest replies, read from the CLI transcript.",
    args: z.object({ sessionId: entityId, limit: z.number().int().min(1).max(50).optional() }),
    categories: ["technical"],
    local: true,
    data: true,
  }),
  session_message: tool({
    description:
      "Send a session a message: read before its next tool call while it works, else typed at its prompt; with questionId, the answer to its ask.",
    args: z.object({
      sessionId: entityId,
      text: typedText(32_000),
      questionId: entityId.optional(),
      keepOpen: z
        .boolean()
        .optional()
        .describe(
          "true keeps the session open from now on, false undoes it; left out, nothing changes.",
        ),
      keepOpenHours,
      deliverNow: z
        .literal(true)
        .optional()
        .describe(
          "Cuts what the session is doing and types this at once. Only when what it does now is wrong or wasted: a command cut in the middle may leave its work half done.",
        ),
    }),
    categories: ["technical"],
    local: false,
    data: false,
  }),
  session_stop: tool({
    description: "Stop a session.",
    args: z.object({ sessionId: entityId }),
    categories: ["technical"],
    local: false,
    data: false,
  }),
  report_up: tool({
    description: "Report the task's result to whoever delegated it.",
    args: z.object({ status: reportStatus, summary: z.string().min(1).max(32_000) }),
    categories: ["technical", "normal"],
    local: false,
    data: false,
  }),
  agent_send: tool({
    description:
      "Send a message to another agent of the same operator; it reaches that agent as peer text, not a task.",
    args: z.object({
      agentId: entityId,
      text: typedText(32_000),
      answerMinutes: z
        .number()
        .int()
        .min(5)
        .max(1440)
        .optional()
        .describe(
          "When you need an answer: with none after this long you get one turn that says so. task_get shows where the message is.",
        ),
    }),
    categories: ["technical", "normal"],
    local: false,
    data: false,
  }),
  followup_set: tool({
    description:
      "Come back once to an open task of yours, to look at something outside that takes time (a pipeline, a deploy, an answer). It fires once and is dropped with the task. Not for your sessions: their report, question or stop wakes you.",
    args: z.object({
      taskId: entityId.optional(),
      minutes: z.number().int().min(5).max(10_080),
      about: typedText(1000).describe("What to look at then, and what decides it."),
    }),
    categories: ["technical", "normal"],
    local: false,
    data: false,
  }),
  followup_drop: tool({
    description: "Drop a follow-up that no longer matters.",
    args: z.object({ followupId: entityId }),
    categories: ["technical", "normal"],
    local: false,
    data: false,
  }),

  action_ask: tool({
    description:
      "Ask the operator for what only they can do: something on a service's own site (steps), a key that an http MCP server of your profile names (secret), the key of a service with an API and no MCP server here (service), or the login of your CLI (login). Never ask for a key, a password or a command in words: a key is typed on their computer and you never see it. It wakes you when it ends.",
    args: z.object({
      kind: z.enum(["steps", "secret", "service", "login"]),
      title: label(160).pipe(z.string().min(1)).describe("What they do, in plain words."),
      why: label(600).optional().describe("What it is for, in one sentence."),
      steps: z
        .array(label(300).pipe(z.string().min(1)))
        .min(1)
        .max(8)
        .optional()
        .describe("For steps: what to click and where, on a screen. Never a command."),
      server: z.string().min(1).max(64).optional().describe("For secret: the server's name."),
      key: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
        .optional()
        .describe("For secret: the key's name in the profile."),
      host: serviceHost
        .optional()
        .describe("For service: the host of its API, as api.example.com. They confirm it."),
      header: serviceHeader
        .optional()
        .describe("For service: the header it takes the key in, when not Authorization: Bearer."),
      check: servicePath
        .optional()
        .describe("For service: a path that only reads and needs the key, to check it."),
    }),
    categories: ["assistant", "technical", "normal"],
    local: false,
    data: false,
  }),
  service_call: tool({
    description:
      "Call the API of a service whose key the operator typed on their computer for you (action_ask, kind service). The node adds the key; you never see it. Plain reads go at once. Writes, and what does not plainly read, wait for the operator's click for exactly these calls: put those of one step together, and a DELETE alone.",
    args: z.object({
      host: serviceHost,
      calls: z.array(serviceCall).min(1).max(MAX_SERVICE_CALLS),
    }),
    categories: ["assistant", "technical", "normal", "session"],
    local: true,
    data: true,
  }),

  brief: tool({
    description: "The task, its context and how to report.",
    args: z.object({}),
    categories: ["session"],
    local: true,
    data: true,
  }),
  report: tool({
    description: "Close this session's part (done, blocked or question) with a summary.",
    args: z.object({ status: reportStatus, summary: z.string().min(1).max(32_000) }),
    categories: ["session"],
    local: false,
    data: false,
  }),
  ask: tool({
    description:
      "Ask the owning agent something without closing the task: a decision, with options when there are some. The answer is typed at your next idle prompt.",
    args: z.object({
      question: z.string().min(1).max(8000),
      options: z
        .array(label(200).pipe(z.string().min(1)))
        .min(2)
        .max(6)
        .optional(),
    }),
    categories: ["session"],
    local: false,
    data: true,
  }),
  progress: tool({
    description:
      "Tell where the work stands at a milestone: in text, what you are on now. It replaces what you said before, and everyone above reads it; it wakes nobody, but for a blocker.",
    args: z.object({
      text: typedText(2000),
      step: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("The step you are on, with total: only when the work has counted steps."),
      total: z.number().int().min(1).max(1000).optional().describe("How many steps there are."),
      next: typedText(300).optional().describe("What comes after this, in one line."),
      blocker: typedText(300)
        .optional()
        .describe(
          "What holds the work, in one line, when nobody has to answer a question: it wakes the owning agent once. Leave it out once it is gone.",
        ),
      effect: z
        .literal(true)
        .optional()
        .describe(
          "Set it when this says that you changed something real outside this computer: wrote to an external system, deployed, published, deleted. Say what, where, and whether it still stands. Tell it at once: the operator sees it.",
        ),
    }),
    categories: ["session"],
    local: false,
    data: false,
  }),
  session_peers: tool({
    description: "The other sessions of this task, with their state.",
    args: z.object({}),
    categories: ["session"],
    local: false,
    data: true,
  }),
  asks_list: tool({
    description:
      "The permission prompts open in sessions of your chains: session, prompt id, agent, question, what it would let happen, its options and whether a rule covers it.",
    args: z.object({}),
    categories: ["assistant"],
    local: false,
    data: true,
  }),
  session_answer: tool({
    description:
      "Answer an open session permission prompt in your chain with yes or no and a reason, only when enabled on the node and covered by the operator's message or rule. Yes covers plain reads in the session folder and, where the node allows it, other commands, reads and edits the operator approved in the chat after the prompt showed. Pushes, deploys, production, deletions and root always require the operator.",
    args: z.object({
      sessionId: entityId,
      askId: entityId,
      choice: z.enum(["yes", "no"]),
      reason: typedText(500),
    }),
    categories: ["assistant"],
    local: false,
    data: false,
  }),
  session_send: tool({
    description:
      "Send a message to another session of this task; it is typed there as peer text at its next idle prompt.",
    args: z.object({ sessionId: entityId, text: typedText(32_000) }),
    categories: ["session"],
    local: false,
    data: false,
  }),
  project_profile_save: tool({
    description:
      "Save the learned profile of this learn session's project: stack, commands, structure, conventions and key paths.",
    args: projectProfile,
    categories: ["session"],
    local: false,
    data: false,
  }),
  ...NANOBOT_TOOLS,
} as const satisfies Record<string, ToolSpec>;

export type ToolName = keyof typeof TOOLS;
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOLS)[N]["args"]>;

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(TOOLS, name);
}

/** The tool names a category sees, in catalog order. */
export function toolsFor(category: ToolCategory): ToolName[] {
  return (Object.keys(TOOLS) as ToolName[]).filter((name) =>
    (TOOLS[name].categories as readonly ToolCategory[]).includes(category),
  );
}

/** Whether a process of `category` may call `name`. */
export function mayCall(category: ToolCategory, name: string): name is ToolName {
  return isToolName(name) && (TOOLS[name].categories as readonly ToolCategory[]).includes(category);
}

/** Announced by a cloud that takes the tools and arguments below (since 1.2). */
export const WORK_STANDING = "work.standing";

/** The tools a node offers only to a cloud that announces `WORK_STANDING`. */
export const STANDING_TOOLS = [
  "followup_set",
  "followup_drop",
] as const satisfies readonly ToolName[];

/** The tools a node offers only to a cloud that announces `ACTIONS_LOCAL`. */
export const ACTION_TOOLS = ["action_ask", "service_call"] as const satisfies readonly ToolName[];

/** The arguments a node offers only to a cloud that announces `WORK_STANDING`. */
export const STANDING_ARGS = {
  progress: ["step", "total", "next", "blocker"],
  delegate: ["again"],
  agent_send: ["answerMinutes"],
  session_start: ["keepOpenHours"],
  session_message: ["keepOpenHours", "deliverNow"],
} as const satisfies Partial<Record<ToolName, readonly string[]>>;

/** The arguments a node offers only to a cloud that announces `agents.placement`. */
export const PLACEMENT_ARGS = {
  agent_create: ["nodeId", "cliProfile"],
  agent_update: ["cliProfile"],
  project_create: ["nodeId"],
  projects_create: ["nodeId"],
} as const satisfies Partial<Record<ToolName, readonly string[]>>;
