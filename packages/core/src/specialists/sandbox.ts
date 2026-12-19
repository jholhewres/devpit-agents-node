import type { SpecialistMissing, SpecialistRuntime } from "@devpit/protocol";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { programOf } from "../windows/programs.ts";
import { SpecialistRefused } from "./signed.ts";

const PULL_MS = 20 * 60_000;
const DOCKER_MS = 10_000;
const SWEEP_MS = 30_000;

/**
 * What isolates an attack's tests here: Docker. The node uses only what the operator
 * has and may already use: it installs nothing, changes no group and never
 * asks for root.
 */
export class Sandboxes {
  private readonly exec: Exec;
  constructor(
    private readonly options: {
      env: Record<string, string | undefined>;
      exec?: Exec;
    },
  ) {
    this.exec = options.exec ?? defaultExec;
  }

  private run(cmd: string[], timeoutMs = DOCKER_MS, env = this.options.env) {
    return this.exec(cmd, { env, timeoutMs }).catch(() => undefined);
  }

  private which(name: string): boolean {
    return programOf(name, this.options.env) !== undefined;
  }

  /** Docker on this very computer: one elsewhere would be sent the code. */
  private async docker(): Promise<{ at: string } | "absent" | "refused" | "remote"> {
    if (!this.which("docker")) return "absent";
    // A context named in the environment goes before a host named there.
    const named = !this.options.env.DOCKER_CONTEXT && this.options.env.DOCKER_HOST;
    const host =
      named ||
      (
        await this.run(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
      )?.stdout.trim();
    if (!host?.startsWith("unix://")) return "remote";
    const version = ["docker", "version", "--format", "{{.Server.Version}}"];
    const server = await this.run(version, DOCKER_MS, this.only(host));
    return server?.code === 0 ? { at: host } : "refused";
  }

  /** The environment in which `docker` is the one at `host`, whatever is chosen meanwhile. */
  private only(host: string): Record<string, string | undefined> {
    return { ...this.options.env, DOCKER_HOST: host, DOCKER_CONTEXT: undefined };
  }

  /** Where the Docker here listens, or what the operator does to have one. */
  async find(): Promise<{ at: string } | SpecialistMissing> {
    const docker = await this.docker();
    if (typeof docker !== "string") return docker;
    const message = {
      absent:
        "There is no isolated environment on this computer, so nothing runs. Install Docker and let this account use it.",
      refused:
        "Docker is installed, but it is stopped or this account may not use it, so nothing runs. Start it, or let this account use it.",
      remote:
        "Docker here leads to another computer, so nothing runs: the code would leave this one.",
    }[docker];
    return { code: "sandbox", message };
  }

  async has({ image }: SpecialistRuntime): Promise<boolean> {
    const found = await this.run(["docker", "image", "inspect", "--format", "ok", image]);
    return found?.code === 0;
  }

  /** Downloads an image by its exact content. Only while installing, never in a run. */
  async pull(runtime: SpecialistRuntime): Promise<void> {
    if (await this.has(runtime)) return;
    const got = await this.run(["docker", "pull", "--quiet", runtime.image], PULL_MS);
    if (got?.code !== 0 || !(await this.has(runtime)))
      throw new SpecialistRefused(
        "download_failed",
        `The environment ${runtime.id} could not be downloaded.`,
      );
  }

  /**
   * Ends the containers a devflow of this pid started: they are Docker's, not
   * children of the node's, and go on without it. `host` is the Docker they were
   * started in, when it is known. False when Docker did not say that they are gone.
   */
  async sweep(pid: number, host?: string): Promise<boolean> {
    const env = host ? this.only(host) : this.options.env;
    const name = `name=^/?devflow-exploit-${pid}-`;
    const look = async () => {
      const ps = ["docker", "ps", "-aq", "--no-trunc", "--filter", name];
      const found = await this.run(ps, SWEEP_MS, env);
      return found?.code === 0
        ? found.stdout.split("\n").filter((id) => /^[0-9a-f]{64}$/.test(id))
        : undefined;
    };
    let clean = false;
    // Again: one that was being made when its devflow ended shows a moment later.
    for (let looks = 0; looks < 5 && !(clean && looks > 1); looks++) {
      if (looks) await Bun.sleep(300);
      const ids = await look();
      if (!ids) return false;
      clean = ids.length === 0;
      if (!ids.length) continue;
      const removed = await this.run(["docker", "rm", "--force", ...ids], SWEEP_MS, env);
      if (!removed || removed.timedOut) return false;
    }
    return clean;
  }
}
