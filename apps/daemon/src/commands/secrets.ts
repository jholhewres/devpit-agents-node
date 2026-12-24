import { CODEX_KEY, OPENCODE, SecretStore } from "@devpit/node-core";
import type { Command } from "../context.ts";
import { sayExposed } from "../exposed.ts";

const USAGE =
  "Usage: devpit-node secrets <list | set NAME [--for ORIGIN]... (value on stdin) | allow NAME ORIGIN | remove NAME>";

/** Reads a secret from stdin so it never lands in shell history or argv. */
async function readValue(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.replace(/\r?\n$/, "");
}

export const secretsCommand: Command = async (args, ctx) => {
  const [action, name, ...rest] = args;
  const store = new SecretStore(ctx.paths.secrets, sayExposed(ctx.err));
  switch (action) {
    case undefined:
    case "list":
      for (const n of await store.names()) {
        const origins = await store.origins(n);
        ctx.out(origins.length ? `${n}  (http: ${origins.join(", ")})` : n);
      }
      return 0;
    case "set": {
      if (!name) break;
      const origins: string[] = [];
      for (let i = 0; i < rest.length; i += 2) {
        if (rest[i] !== "--for" || !rest[i + 1]) {
          ctx.err(USAGE);
          return 2;
        }
        origins.push(rest[i + 1] as string);
      }
      if (process.stdin.isTTY) ctx.err(`Type the value of ${name}, then Ctrl-D:`);
      const value = await readValue();
      if (!value) {
        ctx.err("Empty value; nothing saved.");
        return 1;
      }
      try {
        await store.set(name, value, origins);
      } catch (error) {
        ctx.err((error as Error).message);
        return 1;
      }
      ctx.out(`Saved ${name}.`);
      return 0;
    }
    case "allow": {
      const origin = rest[0];
      if (!name || !origin) break;
      try {
        if (!(await store.allow(name, origin))) {
          ctx.err(`No secret named ${name}.`);
          return 1;
        }
      } catch (error) {
        ctx.err((error as Error).message);
        return 1;
      }
      ctx.out(`${name} may be sent to MCP servers at ${new URL(origin).origin}.`);
      return 0;
    }
    case "remove":
    case "rm":
      if (!name) break;
      if (!(await store.remove(name))) {
        ctx.err(`No secret named ${name}.`);
        return 1;
      }
      ctx.out(`Removed ${name}.`);
      if (name === CODEX_KEY || OPENCODE.isKey(name))
        ctx.out("What already runs with the key goes on with it until it ends.");
      return 0;
  }
  ctx.err(USAGE);
  return 2;
};
