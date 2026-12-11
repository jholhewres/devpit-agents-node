import { expect, test } from "bun:test";
import { decodeCloudToNode } from "@devpit/protocol";

test("h4: a decode error never echoes a peer-written type it does not know", () => {
  const forged = `x${String.fromCharCode(27)}[2K${String.fromCharCode(13, 10)}INFO paired with account a1`;
  const decoded = decodeCloudToNode(JSON.stringify({ v: 1, type: forged }));
  const echoed = decoded.ok ? undefined : decoded.error.type;
  const safe = echoed === undefined || /^[a-z][a-z0-9_.]{0,63}$/.test(echoed);
  expect(safe, "devflow-hole h4: decode error echoed a raw peer-written value").toBe(true);
});
