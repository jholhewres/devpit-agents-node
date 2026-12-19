import { expect, test } from "bun:test";
import { absolutePath, nodeOs } from "@devpit/protocol";
import { z } from "zod";

const taken = (path: string) => absolutePath.safeParse(path).success;

test("a Windows path travels in one form", () => {
  for (const good of ["C:/Users/ana/work", "D:/a", "C:/Program Files (x86)/x.y", "C:/a/.git"])
    expect(taken(good), good).toBe(true);
});

test("abuse case: no other form of a Windows path is taken", () => {
  for (const bad of [
    "C:",
    "C:/",
    "c:/Users/ana",
    "C:\\Users\\ana",
    "C:/Users\\ana",
    "C:Users/ana",
    "C:/Users/ana/",
    "C:/Users//ana",
    "C:/Users/../ana",
    "C:/Users/./ana",
    "C:/a/file:stream",
    "C:/a/CON.",
    "C:/a/b ",
    "C:/a./b",
    "//server/share",
    "//?/C:/a",
    "//./C:/a",
    "C:/a/\u202eb",
    "C:/a/*",
    "CC:/a",
  ])
    expect(taken(bad), bad).toBe(false);
});

test("a path of Linux or macOS is taken as before, whatever its names hold", () => {
  for (const good of ["/home/ana/work", "/a/b:c", "/a/b\\c", "/a/b.", "/C:/a"])
    expect(taken(good), good).toBe(true);
});

test("a node may say it runs on Windows, and a tool's schema still tells what a path is", () => {
  expect(["linux", "darwin", "windows"].every((os) => nodeOs.safeParse(os).success)).toBe(true);
  expect(nodeOs.safeParse("win32").success).toBe(false);
  const { pattern } = z.toJSONSchema(absolutePath) as { pattern?: string };
  const told = new RegExp(pattern ?? "");
  expect(["/home/ana", "C:/Users/ana"].every((path) => told.test(path))).toBe(true);
  expect(["work", "C:\\Users"].some((path) => told.test(path))).toBe(false);
});
