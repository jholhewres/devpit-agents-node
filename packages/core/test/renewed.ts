import { expect } from "bun:test";
import type { DevpitNode, Supervisor } from "@devpit/node-core";
import type { NodeToCloud } from "@devpit/protocol";
import { type FakeCloud, until } from "./fake-cloud.ts";

/** Has the node connect again as soon as it is quiet; what comes back expects `type` before that. */
export function renewsWhenQuiet(
  { node, cloud, supervisor }: { node: DevpitNode; cloud: FakeCloud; supervisor: Supervisor },
  type: NodeToCloud["type"],
) {
  let renewed = false;
  supervisor.whenQuiet(() => {
    if (!renewed) renewed = node.connection.renew();
  });
  return async () => {
    await until(() => cloud.connections === 2 && node.connection.online, 10_000);
    const told = cloud.received.filter(({ message }) => message.type === type);
    expect(told.map(({ socket }) => socket)).toEqual([1]);
  };
}
