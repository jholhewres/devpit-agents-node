import type { Engine, EngineLaunch, EngineProcess, StreamItem } from "../src/engine.ts";

/** What the fake CLI does with a message, besides ending. */
export type Act = "answer" | "silent" | "die" | "builtin";

/**
 * A CLI that is not Claude Code, for tests: its program is `cat`, which ends when
 * nothing more is said to it or when it is ended, and what it says is made here.
 */
export class FakeEngine implements Engine {
  readonly id = "codex";
  readonly name = "Fake CLI";
  readonly capabilities = {
    resume: true,
    interrupt: true,
    compact: true,
    asksPermission: false,
    folderLimit: "sandbox",
    ownServers: false,
    turnTools: [],
    webSearch: false,
    resumesAnywhere: false,
    secretAddresses: true,
    reportsUsage: true,
  } as const;
  act: Act = "answer";
  answer = "Hello";
  here = true;
  /** Every launch and message it was given. */
  readonly launched: EngineLaunch[] = [];
  readonly told: string[] = [];
  private readonly known = new Set<string>();

  constructor(private readonly env: Record<string, string> = { PATH: "/usr/bin:/bin" }) {}

  installed = () => this.here;
  missing = () => `${this.name} is not installed on this node.`;
  refused = async () => ({ code: "cli_login", message: `${this.name} is not logged in.` });
  login = async (profiles?: string[]) => ({
    ...(profiles?.[0] ? { profile: profiles[0] } : {}),
    configDir: "/fake",
    env: this.env,
  });
  readOutside = async () => false;
  refresh = async () => false;
  compact = async ({ id }: { id: string }) => this.known.has(id);

  async open(
    launch: EngineLaunch,
    spawn: Parameters<Engine["open"]>[1],
    { heard }: Parameters<Engine["open"]>[2] = {},
  ): Promise<EngineProcess> {
    this.launched.push(launch);
    const proc = await spawn(["/bin/cat"], this.env);
    const queue: StreamItem[] = [];
    let wake = () => {};
    let over = false;
    proc.exited.then(() => {
      over = true;
      wake();
    });
    const resume = launch.kind === "turn" ? launch.resume : undefined;
    const session = resume ?? `fake-${this.launched.length}`;
    const servers = launch.kind === "bare" ? [] : launch.servers;
    const put = (...items: StreamItem[]) => {
      queue.push(...items);
      heard?.();
      wake();
    };
    const say = (text: string) => {
      this.told.push(text);
      if (resume && !this.known.has(resume))
        return put({ kind: "result", result: { ok: false, conversationMissing: true } });
      this.known.add(session);
      put(
        { kind: "event", event: { kind: "init", cliSessionId: session } },
        { kind: "mcp", servers: servers.map((name) => ({ name, status: "connected" })) },
        {
          kind: "setup",
          permissionMode: "dontAsk",
          tools:
            this.act === "builtin"
              ? ["Shell"]
              : launch.kind === "bare"
                ? []
                : servers.map((s) => `mcp__${s}__x`),
        },
      );
      if (this.act === "die") proc.kill("SIGKILL");
      if (this.act !== "answer") return;
      put(
        { kind: "event", event: { kind: "text", text: this.answer } },
        {
          kind: "result",
          result: {
            ok: true,
            result: this.answer,
            cliSessionId: session,
            usage: { inputTokens: 10, outputTokens: 2 },
          },
        },
      );
    };
    async function* items() {
      for (;;) {
        for (let next = queue.shift(); next; next = queue.shift()) yield next;
        if (over) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (queue.length || over) resolve();
        });
      }
    }
    return {
      say,
      hangUp: async () => void (await proc.stdin.end()),
      items: items(),
      errors: async () => "",
      interrupt: () => put({ kind: "result", result: { ok: false, errorMessage: "interrupted" } }),
      kill: () => proc.kill(),
      exited: proc.exited,
    };
  }
}
