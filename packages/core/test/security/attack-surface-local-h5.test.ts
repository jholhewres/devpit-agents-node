import { expect, test } from "bun:test";
import { maskTold } from "../../src/mask.ts";
import { classifyRequest } from "../../src/sessions/action.ts";
import { callOf } from "../../src/sessions/call.ts";

/** Made up, and put together here so that no scanner takes this file for one that leaks. */
const word = "h8Zk2pQ9" + "vLx7";

test("surface-local-h5: a password in a command's own flag or variable is told whole", () => {
  const commands = [
    `SSHPASS=${word} sshpass -e ssh build uptime`,
    `redis-cli -a ${word} ping`,
    `podman login -u me -p ${word} registry`,
    `mariadb -p${word} app`,
    `zip -P ${word} out notes`,
  ];
  const told = commands.filter((command) => {
    const request = {
      tool: "Bash",
      input: { command },
      cwd: "/w",
      shown: { input: { command }, cut: false },
    };
    const { call } = callOf(request, { partly: false, checkout: {}, mask: maskTold });
    const { summary } = classifyRequest(request, "/w").action;
    return `${call?.command ?? ""}\n${summary}`.includes(word);
  });
  expect(told.length, "devflow-hole surface-local-h5: a command left with its password in it").toBe(
    0,
  );
});
