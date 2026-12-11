import { SecretStore } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node secrets <list | set NAME (value on stdin) | remove NAME>";

/** Reads a secret from stdin so it never lands in shell history or argv. */
async function readValue(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.replace(/\r?\n$/, "");
}

export const secretsCommand: Command = async (args, ctx) => {
  const [action, name] = args;
  const store = new SecretStore(ctx.paths.secrets);
  switch (action) {
    case undefined:
    case "list":
      for (const n of await store.names()) ctx.out(n);
      return 0;
    case "set": {
      if (!name) break;
      if (process.stdin.isTTY) ctx.err(`Type the value of ${name}, then Ctrl-D:`);
      const value = await readValue();
      if (!value) {
        ctx.err("Empty value; nothing saved.");
        return 1;
      }
      await store.set(name, value);
      ctx.out(`Saved ${name}.`);
      return 0;
    }
    case "remove":
      if (!name) break;
      if (!(await store.remove(name))) {
        ctx.err(`No secret named ${name}.`);
        return 1;
      }
      ctx.out(`Removed ${name}.`);
      return 0;
  }
  ctx.err(USAGE);
  return 2;
};
