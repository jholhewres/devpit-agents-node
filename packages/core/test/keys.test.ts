import { describe, expect, test } from "bun:test";
import { typedKind } from "../src/sessions/keys.ts";

const ESC = "\u001b";
const kinds = (inputs: string[]) =>
  inputs.map((text) => [text, typedKind(new TextEncoder().encode(text))]);
const all = (inputs: string[], kind: string) =>
  expect(kinds(inputs)).toEqual(inputs.map((text) => [text, kind]));

describe("what the web sent to a live terminal, by its kind", () => {
  test("Esc or Ctrl-C by itself stops; the start of another key does not", () => {
    all([ESC, "\u0003"], "stop");
    all([`${ESC}[A`, `${ESC}${ESC}`, `${ESC}f`, "\u0003\u0003", "\u0004"], "keys");
  });

  test("a button pressed or let go is a tap, also among other reports", () => {
    all([`${ESC}[<0;8;28M`, `${ESC}[<0;8;28m`, `${ESC}[<2;1;1M`, `${ESC}[<4;1;1M`], "tap");
    all([`${ESC}[<0;8;28M${ESC}[<0;8;28m`, `${ESC}[<65;1;1M${ESC}[<0;1;1M`], "tap");
  });

  test("the wheel, a drag, the focus and the terminal's own answers only look", () => {
    all(
      [`${ESC}[<64;1;1M`, `${ESC}[<65;9;9M${ESC}[<65;9;9M`, `${ESC}[<32;8;9M`, `${ESC}[<35;8;9M`],
      "view",
    );
    all([`${ESC}[I`, `${ESC}[O`, `${ESC}[?1;2c`, `${ESC}[>0;276;0c`, `${ESC}[12;40R`], "view");
    all(
      [`${ESC}[?2026;2$y`, `${ESC}]11;rgb:0000/0000/0000${ESC}\\`, `${ESC}]10;rgb:f/f/f\u0007`],
      "view",
    );
  });

  test("anything else is keys, and so is anything with a key in it", () => {
    all(["1", "\r", "yes\r", " ", `${ESC}[B`, `${ESC}OB`, `${ESC}[200~text${ESC}[201~`], "keys");
    all([`${ESC}[<65;1;1M1`, `${ESC}[I\r`, `${ESC}[<0;8;28`, "é", "\u007f"], "keys");
  });
});
