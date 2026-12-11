import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { loadCredentials, nodePaths } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h4: a credentials file whose token lost its quotes prints it in the error", async () => {
  const paths = nodePaths(home.home);
  await writeFile(
    paths.credentials,
    '{"nodeId":"n1","accountId":"acc1","token":tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2}\n',
    { mode: 0o600 },
  );
  let message = "";
  try {
    await loadCredentials(paths);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(
    message.includes("SECRET"),
    "devflow-hole item5-h4: credentials parse error echoed the token",
  ).toBe(false);
});
