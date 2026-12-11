import { expect, test } from "bun:test";
import { parseWith, pollResponse } from "@devpit/protocol";

test("h7: the cloud's poll answer alone cannot plant a device key the node will trust", () => {
  const parsed = parseWith(pollResponse, {
    status: "approved",
    nodeId: "01JF4Z8Q9R6S7T8V9W0X1Y2Z3A",
    accountId: "01JF4Z8Q9R6S7T8V9W0X1Y2Z3B",
    token: "dpn_Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5",
    devices: [
      {
        deviceId: "planted-by-cloud",
        alg: "EdDSA",
        publicKey: "QXR0YWNrZXJLZXlBdHRhY2tlcktleUF0dGFja2VyS2V5",
      },
    ],
  });
  const devices = parsed.ok ? (parsed.value as Record<string, unknown>).devices : undefined;
  const trusted = Array.isArray(devices) ? devices.length : 0;
  expect(trusted, "devflow-hole h7: unsigned cloud-sent device key taken as trust root").toBe(0);
});
