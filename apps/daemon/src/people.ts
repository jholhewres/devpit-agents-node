import { dirname, join } from "node:path";
import { type Logger, People } from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { isCompiled, selfCommand } from "./install.ts";

/** Who keeps the people of a team apart on this computer. */
export function peopleOf(
  ctx: CommandContext,
  options: { claudeBin: () => string | undefined; logger?: Logger },
): People {
  return new People({
    dir: ctx.paths.people,
    home: ctx.paths.home,
    env: ctx.env,
    self: selfCommand(),
    // Not built, it is its sources: the whole repository.
    ...(isCompiled() ? {} : { read: [join(dirname(Bun.main), "../../..")] }),
    ...options,
  });
}
