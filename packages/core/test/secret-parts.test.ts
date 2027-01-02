import { expect, test } from "bun:test";
import type { TurnEvent } from "@devpit/protocol";
import { sized } from "../src/cli-output.ts";
import { HiddenValues } from "../src/hide-values.ts";
import { masking } from "../src/mask.ts";
import { partsOf } from "../src/secret-parts.ts";
import { hideKey } from "../src/services/hide.ts";

const KEY = "made-up-key-1234567890";
const PAIR = Buffer.from(`ana@example.com:${KEY}`).toString("base64");

test.each([
  ["as it is", KEY],
  ["after its scheme", `Token ${KEY}`],
  ["after a scheme and spaces", `Bearer   ${KEY}`],
  ["named after a scheme", `Token token="${KEY}", email="ana@example.com"`],
  ["in a cookie", `session=${KEY}; theme=dark`],
  ["in a pair", `ana@example.com:${KEY}`],
  ["in the last of three", `acct:eu:${KEY}`],
  ["in an address", `https://ana:${KEY}@db.example.com/a`],
  ["after a bar", `12|${KEY}`],
  ["after another sign", `acct§${KEY}`],
  ["after a dot", `app7.${KEY}`],
  ["in a Basic pair", `Basic ${PAIR}`],
])("a key kept %s is hidden wherever it stands alone", (_, value) => {
  const text = `The credential ${KEY} is not valid here`;
  expect(hideKey(value, text)).not.toContain(KEY);
  expect(new HiddenValues([], [value]).hide(text)).not.toContain(KEY);
  expect(new HiddenValues([value]).hide(text)).not.toContain(KEY);
  expect(masking([value])(text)).not.toContain(KEY);
  expect(hideKey(value, encodeURIComponent(text))).not.toContain(KEY);
  expect(hideKey(value, `got ${value}.`)).toBe("got [hidden].");
});
test.each(["QwErTyUiOpAsDfGhJkLz", "73519284"])(
  "the secret half %s of a pair is hidden",
  (half) => {
    expect(hideKey(`acct:${half}`, `The secret ${half} is not valid`)).not.toContain(half);
    expect(masking([`acct:${half}`])(`The secret ${half} is not valid`)).not.toContain(half);
  },
);
test.each(["|", ":", ";", "!", "#", "$", "@", "·"])(
  "what follows %s is hidden, letters alone too",
  (sign) => {
    const half = "QwErTyUiOpAsDfGhJkLz";
    const text = `The secret ${half} is not valid`;
    const value = `12${sign}${half}`;
    expect(hideKey(value, text)).not.toContain(half);
    expect(new HiddenValues([value]).hide(text)).not.toContain(half);
    expect(masking([value])(text)).not.toContain(half);
  },
);
test("a key where a long text is cut is hidden before it is", () => {
  const most = KEY.slice(0, -1);
  const hidden = new HiddenValues([], [KEY]);
  for (const [kind, at] of [
    ["tool_result", 8000],
    ["text", 256_000],
  ] as const) {
    const text = ".".repeat(at - most.length) + KEY + ".".repeat(20_000);
    const event = { kind, text, toolUseId: "u", isError: false } as unknown as TurnEvent;
    const [out] = hidden.event(event).map(sized);
    expect(JSON.stringify(out)).not.toContain(most);
    expect(JSON.stringify(out).length).toBeLessThan(text.length);
  }
});
test("a short key after its scheme is hidden too, and its scheme is not", () => {
  expect(hideKey("Token ab12", "Token ab12, or ab12 alone: a Token")).toBe(
    "[hidden], or [hidden] alone: a Token",
  );
});
test("the words of a key's fields are no part of it", () => {
  expect(partsOf(`Token token="${KEY}", email="a@b.co"`)).not.toContain("token");
  expect(partsOf("").length).toBe(0);
  expect(masking([`Token ${KEY}`])("The Token of ana is here")).toBe("The Token of ana is here");
});
test("the start of a part waits in a streamed text", () => {
  const hidden = new HiddenValues([], [`Token ${KEY}`]);
  const out = [KEY.slice(0, 9), KEY.slice(9), " end"].flatMap((text) =>
    hidden.event({ kind: "text_delta", text }),
  );
  expect(JSON.stringify(out)).not.toContain(KEY.slice(0, 9));
});
