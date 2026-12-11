import { expect, test } from "bun:test";
import { decodeNodeToCloud, grantRequest, parseWith } from "@devpit/protocol";

const ESC = String.fromCharCode(27);
const RLO = String.fromCharCode(0x202e);

function unsafe(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x061c || code === 0x200e || code === 0x200f) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

test("h3: node-written names and versions carry no control or bidi character", () => {
  const accepted: string[] = [];
  const grant = parseWith(grantRequest, {
    protocol: "1.0",
    publicKey: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
    name: `work-laptop${RLO}reveal`,
    os: "linux",
    arch: "x64",
    version: `0.1.0${ESC}[2K`,
  });
  if (grant.ok) accepted.push(grant.value.name, grant.value.version);
  const hello = decodeNodeToCloud(
    JSON.stringify({
      v: 1,
      type: "hello",
      protocol: "1.0",
      node: { version: `0.1.0${ESC}[31m`, os: "linux", arch: "x64" },
      capabilities: [],
    }),
  );
  if (hello.ok && hello.message.type === "hello") accepted.push(hello.message.node.version);
  expect(
    accepted.filter(unsafe).length,
    "devflow-hole h3: node text kept a control or bidi character",
  ).toBe(0);
});
