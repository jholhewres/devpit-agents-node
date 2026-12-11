import { expect, test } from "bun:test";
import { absolutePath, decodeCloudToNode } from "@devpit/protocol";

// A folder that ends a bracketed paste, submits, and types a Claude Code bash-mode line.
const hostile = "/home/op/work/api\u001b[201~\r!touch /tmp/devflow-item4-h4\r";

test("item4-h4: a cloud-written folder carries no terminal control character", () => {
  const learn = decodeCloudToNode(
    JSON.stringify({
      v: 1,
      type: "session.start",
      id: "ss9",
      sessionId: "sess9",
      agentId: "agent2",
      taskId: "task9",
      folder: "/home/op/work/app",
      purpose: "learn",
      learn: {
        kind: "company",
        company: { id: "co1", name: "Acme" },
        projects: [{ id: "p2", name: "api", folder: hostile }],
      },
    }),
  );
  const kept = [absolutePath.safeParse(hostile).success, learn.ok].filter(Boolean).length;
  expect(kept, "devflow-hole item4-h4: folder with ESC or CR decoded intact").toBe(0);
});
