import { expect, test } from "bun:test";
import { grantResponse, parseWith } from "@devpit/protocol";

test("h5: a verification URL on plain http is accepted only for a loopback host", () => {
  const grant = parseWith(grantResponse, {
    grantId: "01JF4Z8Q9R6S7T8V9W0X1Y2Z3C",
    userCode: "WDJB-MJHT",
    verificationUri: "http://198.51.100.7/pair",
    verificationUriComplete: "http://198.51.100.7/pair?code=WDJB-MJHT",
    pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
    interval: 5,
    expiresIn: 600,
  });
  expect(grant.ok, "devflow-hole h5: plaintext non-loopback verification URL accepted").toBe(false);
});
