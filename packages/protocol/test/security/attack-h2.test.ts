import { expect, test } from "bun:test";
import { decodeCloudToNode, grantResponse, httpError, parseWith } from "@devpit/protocol";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const clipboard = `${ESC}]52;c;ZWNobyBvd25lZA==${BEL}`;
const link = `${ESC}]8;;https://198.51.100.7/pair${BEL}`;

function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

test("h2: cloud-written text the node prints carries no terminal escape", () => {
  const accepted: string[] = [];
  const refused = decodeCloudToNode(
    JSON.stringify({
      v: 1,
      type: "refused",
      reason: "outdated",
      message: `Update devpit-node.${clipboard}`,
    }),
  );
  if (refused.ok && refused.message.type === "refused" && refused.message.message) {
    accepted.push(refused.message.message);
  }
  const failure = parseWith(httpError, { error: `grant_not_found${clipboard}` });
  if (failure.ok) accepted.push(failure.value.error);
  const grant = parseWith(grantResponse, {
    grantId: "01JF4Z8Q9R6S7T8V9W0X1Y2Z3C",
    userCode: "WDJB-MJHT",
    verificationUri: `https://agents.devpit.test/pair${link}`,
    pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
    interval: 5,
    expiresIn: 600,
  });
  if (grant.ok) accepted.push(grant.value.verificationUri);
  expect(
    accepted.filter(hasControl).length,
    "devflow-hole h2: cloud text kept a terminal escape sequence",
  ).toBe(0);
});
