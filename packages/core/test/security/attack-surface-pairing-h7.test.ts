import { expect, test } from "bun:test";
import { join } from "node:path";
import { ApprovalKeys, writePrivateFile } from "@devpit/node-core";
import { approvalSigner } from "../fake-connections.ts";
import { tempHome } from "../helpers.ts";

test("surface-pairing-h7: a withdrawn approval key stays out while the operator trusts another", async () => {
  const home = await tempHome();
  try {
    const path = join(home.home, "node", "approval-keys.json");
    const leaked = approvalSigner("k-1").key;
    const seen = approvalSigner("k-2").key;
    const latest = approvalSigner("k-3").key;
    let revived = 0;
    for (let round = 0; round < 60; round++) {
      await writePrivateFile(
        path,
        JSON.stringify({ nodeId: "n1", keys: [leaked], offered: [leaked, seen] }),
      );
      const node = new ApprovalKeys(path);
      const command = new ApprovalKeys(path);
      // The cloud names only k-3 now, as the operator trusts the k-2 they saw.
      const offer = () => node.offer("n1", [latest]);
      const trust = () => command.trust([seen.publicKey]);
      await Promise.all(round % 2 ? [offer(), trust()] : [trust(), offer()]);
      const kept = await node.get();
      if (kept?.keys.some((key) => key.id === leaked.id)) revived++;
    }
    expect(revived, "devflow-hole h7: a withdrawn approval key was trusted again").toBe(0);
  } finally {
    await home.cleanup();
  }
}, 20_000);
