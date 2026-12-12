import { expect, test } from "bun:test";
import { join } from "node:path";
import { Approvals, DevpitNode, nodePaths, writePrivateFile } from "@devpit/node-core";
import { approvalSigner } from "../fake-connections.ts";
import { tempHome } from "../helpers.ts";

test("surface-pairing-h2: an approval written to disk without a trusted signature lets nothing out", async () => {
  const home = await tempHome();
  try {
    const paths = nodePaths(join(home.home, "node"));
    const url = "ws://127.0.0.1:9/node";
    const node = new DevpitNode({
      paths,
      credentials: {
        nodeId: "n1",
        accountId: "acc1",
        token: "t".repeat(43),
        cloud: url,
        pairedAt: "x",
      },
      url,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      defaultName: "studio",
    });
    const approvals = new Approvals({
      node,
      nodeId: "n1",
      path: paths.approvals,
      keysPath: paths.approvalKeys,
      waitMs: 50,
    });
    const trusted = approvalSigner("k-1");
    await approvals.keys.offer("n1", [trusted.key]);
    // Signed by nobody the node trusts: only the public key is claimed, which is no secret.
    const { grant } = approvalSigner("k-other").grant({ id: "forged-1" });
    await writePrivateFile(
      paths.approvals,
      JSON.stringify({
        held: [{ grant, used: 0, key: trusted.key.publicKey }],
        spent: {},
      }),
    );
    // Refusing the file whole is as good as dropping the entry.
    const permitted = await approvals
      .permit({
        agentId: "ag1",
        turnId: "turn1",
        server: "composio",
        tool: "GMAIL_SEND",
        args: { to: "someone" },
      })
      .then(
        (p) => p.ok,
        () => false,
      );
    expect(permitted, "devflow-hole h2: an unsigned approval on disk was taken as signed").toBe(
      false,
    );
  } finally {
    await home.cleanup();
  }
});
