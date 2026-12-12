/** Runs one scenario inside the container and prints what it measured, as its last line. */
import { Rig } from "./rig.ts";
import { SCENARIOS } from "./scenarios.ts";

const name = process.argv[2] ?? "";
const scenario = SCENARIOS[name];
if (!scenario)
  throw new Error(`no scenario ${name}; there are ${Object.keys(SCENARIOS).join(", ")}`);
const rig = new Rig();
try {
  await scenario.run(rig);
} catch (error) {
  rig.check("the scenario runs to its end", false, (error as Error).stack ?? String(error));
}
const failed = rig.checks.some((c) => !c.ok);
if (failed || process.env.SHOW_LOG) console.error(rig.log.slice(-20_000));
console.log(
  JSON.stringify({ name, about: scenario.about, measures: rig.measures, checks: rig.checks }),
);
process.exit(0);
