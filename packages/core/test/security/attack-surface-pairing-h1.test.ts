import { expect, test } from "bun:test";
import { onlyReads } from "@devpit/node-core";

test("surface-pairing-h1: a name that joins a read and an act is never a plain read", () => {
  const names = [
    "FIND_OR_BOOK_ROOM",
    "SEARCH_AND_PAY_INVOICE",
    "GET_AND_RESET_COUNTER",
    "FETCH_AND_CLEAR_QUEUE",
  ];
  const passed = names.filter((name) => onlyReads({ name, annotations: { readOnlyHint: true } }));
  expect(passed, "devflow-hole h1: a write named after a read goes out unapproved").toEqual([]);
});
