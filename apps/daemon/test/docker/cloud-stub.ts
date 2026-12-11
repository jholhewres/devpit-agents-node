// The tests' fake cloud as a program, for inside the container: a node there only takes a
// plain connection from loopback. Port 8787 is the cloud; 8788 is how the test drives it.
import { decodeCloudToNode } from "@devpit/protocol";
import { FakeCloud } from "../../../../packages/core/test/fake-cloud.ts";

const cloud = new FakeCloud({
  port: 8787,
  pairing: { token: `docker-${"t".repeat(40)}`, nodeId: "n1", accountId: "acc1" },
});
Bun.serve({
  hostname: "127.0.0.1",
  port: 8788,
  fetch: async (req) => {
    if (req.method === "GET")
      return Response.json({ open: cloud.open, received: cloud.received.map((r) => r.message) });
    const message = decodeCloudToNode(await req.text());
    if (!message.ok) return Response.json(message, { status: 400 });
    cloud.send(message.message);
    return Response.json({ ok: true });
  },
});
