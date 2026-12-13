import { DIAGNOSIS_MINUTES, Diagnosis } from "@devpit/node-core";
import type { Command } from "../context.ts";

const { default: DEFAULT, max: MAX } = DIAGNOSIS_MINUTES;
const USAGE = `Usage: devpit-node diagnose [on [MINUTES]|off]   (1 to ${MAX} minutes, ${DEFAULT} when not given)`;

/** A closer log for a while, taken up by the running service within seconds. */
export const diagnoseCommand: Command = async (args, ctx) => {
  const [what, given, ...rest] = args;
  const minutes = given === undefined ? DEFAULT : /^\d{1,4}$/.test(given) ? Number(given) : 0;
  const known = what === undefined || what === "on" || (what === "off" && given === undefined);
  if (!known || rest.length || minutes < 1 || minutes > MAX) {
    ctx.err(USAGE);
    return 2;
  }
  const diagnosis = new Diagnosis(ctx.paths.diagnosis);
  if (what === "on") await diagnosis.start(minutes);
  if (what === "off") await diagnosis.stop();
  const until = await diagnosis.until();
  if (!until) {
    ctx.out("The log is the usual one.");
    return 0;
  }
  const left = Math.ceil((until.getTime() - Date.now()) / 60_000);
  ctx.out(
    `The log is closer for ${left} more minute${left === 1 ? "" : "s"}, then goes back by itself.`,
  );
  ctx.out("It says what each session, its terminal and the node did, and when.");
  ctx.out("It never has what was typed, what is on a screen, or a command.");
  return 0;
};
