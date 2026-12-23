import { describe, expect, test } from "bun:test";
import { menuOn } from "../src/sessions/ask.ts";
import { formKey, formOf, parseForm, showsForm } from "../src/sessions/form.ts";

// As Claude Code 2.1.356 draws them.
const RULE = "\u2500".repeat(60);
const HEAD = "  MCP server \u201cdevflow\u201d requests your input";
const NAV = "  \u2191/\u2193 to navigate \u00b7 esc to cancel";
const empty = [
  "\u276f a prompt of before",
  RULE,
  HEAD,
  "",
  "  This switches devflow on here.",
  "  - writes devflow.yaml",
  "  \u2026 (+3 more lines)",
  "",
  "    Accept  \u276f Decline",
  "",
  NAV,
  "",
];
const targets = (field: string, buttons: string) => [
  RULE,
  HEAD,
  "",
  "  Run the attack?",
  "",
  field,
  "                          \u2502 The attack may send requests to: https://example.com;",
  "                          \u2502 https://staging.example.com.",
  "",
  buttons,
  "",
  "  \u2191/\u2193 to navigate \u00b7 backspace to unset \u00b7 space to toggle \u00b7 esc to cancel",
];
const asked = (over: object = {}) =>
  formOf({
    server: "devflow",
    message:
      "This switches devflow on here.\n\n- writes devflow.yaml\n- readies the attack\n\nDone.",
    fields: 0,
    ...over,
  });
const attack = asked({
  message: "Run the attack?",
  fields: 1,
  field: { title: "Allow these targets", description: "The attack may send requests" },
});

describe("an MCP server's form", () => {
  test("is read from the end of the screen, and no message is typed over it", () => {
    expect(parseForm(empty)).toMatchObject({ server: "devflow", selected: "decline" });
    expect(menuOn(empty)).toBe(true);
    // Something came after it, or its buttons do not show.
    expect(parseForm([...empty, "\u276f "])).toBeUndefined();
    expect(parseForm(empty.filter((line) => !line.includes("Accept")))).toBeUndefined();
  });

  test("offers what a yes or no can answer, and nothing for any other", () => {
    expect(asked()?.options).toEqual(["accept", "decline"]);
    expect(attack?.options).toEqual(["accept", "without", "decline"]);
    for (const other of [
      { fields: 2 },
      { fields: 1 },
      { fields: -1 },
      { cut: true },
      { fields: undefined },
    ])
      expect(asked(other)?.options).toEqual([]);
    expect(asked({ server: "" })).toBeUndefined();
  });

  test("is the one told only with its server, its text and its field", () => {
    const shown = parseForm(empty);
    const form = asked();
    if (!shown || !form) throw new Error("no form");
    expect(showsForm(shown, form)).toBe(true);
    expect(showsForm(shown, { ...form, server: "other" })).toBe(false);
    expect(showsForm(shown, { ...form, message: "This deletes it all." })).toBe(false);
    // Only a text the screen cuts may be longer than what it shows.
    const whole = parseForm(empty.filter((line) => !line.includes("more lines")));
    expect(whole && showsForm(whole, form)).toBe(false);
  });

  test("gets the key that brings it closer, and Enter only with the answer in place", () => {
    if (!attack) throw new Error("no form");
    const off = "    Allow these targets:  No";
    const on = "    Allow these targets:  Yes";
    const at = (field: string, buttons: string, choice: "accept" | "without" | "decline") => {
      const shown = parseForm(targets(field, buttons));
      if (!shown) throw new Error("not read");
      expect(showsForm(shown, attack)).toBe(true);
      return formKey(shown, attack, choice);
    };
    const mark = (field: string) => field.replace("    A", "  \u276f A");
    const [none, accept, decline] = [
      "    Accept    Decline",
      "  \u276f Accept    Decline",
      "    Accept  \u276f Decline",
    ];
    expect(at(mark(off), none, "accept")).toBe("Space");
    expect(at(mark(on), none, "accept")).toBe("Down");
    expect(at(off, accept, "accept")).toBe("Up");
    expect(at(on, accept, "accept")).toBe("Enter");
    expect(at(on, accept, "without")).toBe("Up");
    expect(at(off, accept, "without")).toBe("Enter");
    expect(at(off, decline, "without")).toBe("Left");
    expect(at(off, accept, "decline")).toBe("Right");
    expect(at(off, decline, "decline")).toBe("Enter");
    // Two marks, or none: nothing says where a key would go.
    expect(at(mark(off), accept, "accept")).toBeUndefined();
    expect(at(off, none, "decline")).toBeUndefined();
  });
});
