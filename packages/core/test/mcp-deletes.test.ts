import { expect, test } from "bun:test";
import { deletes } from "../src/sessions/mcp-deletes.ts";

test.each([
  ...["delete_issue", "deleteIssue", "removeMember", "destroy", "purge_cache", "trash_folder"],
  ...["drop_table", "empty_folder", "batch_delete", "find_and_delete", "deletefile", "DELETE"],
  ...["rm", "rm_file", "bulkdelete", "get_and_clear", "find_and_drop"],
  ...["repo__delete", "executeDestructive", "get_or_remove", "apagar_nota", "excluirCliente"],
])("%s deletes", (tool) => {
  expect(deletes(tool, {})).toBe(true);
  // Its server's word frees none.
  expect(deletes(tool, {}, { readOnly: true, destructive: false })).toBe(true);
});

test.each([
  ...["list_trash", "get_deleted_items", "listRemoved", "create_issue", "update_page", "send"],
  ...["query", "undelete", "dropbox_upload", "search_empty_rooms", "removed_list"],
])("%s does not", (tool) => {
  expect(deletes(tool, {})).toBe(false);
});

test("a server's word that it does counts, and that it says nothing does not", () => {
  expect(deletes("sync", {}, { readOnly: false, destructive: true })).toBe(true);
  expect(deletes("sync", {}, { readOnly: false, destructive: false })).toBe(false);
});

test.each<[object, boolean]>([
  [{ action: "delete" }, true],
  [{ method: "DELETE", path: "/x" }, true],
  [{ name: "deleteJiraIssue", inputs: {} }, true],
  [{ requests: [{ operation: "row.remove" }] }, true],
  [{ operations: ["create", "delete"] }, true],
  [{ sql: "with a as (select 1) delete from t" }, true],
  [{ query: "DROP TABLE users" }, true],
  [{ query: "mutation X { deleteIssue(id: 1) { ok } }" }, true],
  [{ sql_query: "ALTER TABLE users DROP COLUMN email" }, true],
  [{ sqlQuery: "drop materialized view x" }, true],
  [{ queries: ["select 1", "DELETE u FROM users u JOIN x"] }, true],
  [{ script: "begin; truncate users" }, true],
  [{ query: 'mutation { issueDelete(id: "1") { success } }' }, true],
  [{ query: "mutation { issueBatchDelete (ids: []) { success } }" }, true],
  [{ http_method: "DELETE" }, true],
  [{ actionType: "remove" }, true],
  [{ toolSlug: "GMAIL_DELETE_MESSAGE" }, true],
  [{ command: "rm -rf /x" }, true],
  [{ cmd: "delete pod web" }, true],
  [{ delete: true }, true],
  [{ sql: "DELETE users WHERE 1=1" }, true],
  [{ command: "ls -la rm" }, false],
  [{ delete: false, deleted: true, removeDuplicates: true }, false],
  [{ file_name: "delete-me.txt" }, false],
  [{ query: "query { removedItems(id: 1) { id } }" }, false],
  [{ query: "mutation { issueCreate(title: 1) { removedAt } }" }, false],
  [{ sql: "alter table users add column dropped int" }, false],
  [{ action: "create", title: "delete" }, false],
  [{ name: "Delete the old logs" }, false],
  [{ query: "how to delete from a list" }, false],
  [{ body: "please drop the subject" }, false],
  [{ body: "Delete files where possible" }, false],
  [{ sql: "select deleted from t" }, false],
])("by its arguments: %j is %p", (args, said) => {
  expect(deletes("run", args)).toBe(said);
});

test("abuse case: a delete after a lot of something else is still found", () => {
  const rows = Array(20_000).fill({ action: "create" });
  expect(deletes("run", { rows: [...rows, { action: "delete" }] })).toBe(true);
  expect(deletes("run", { sql: `${"select 1;\n".repeat(50_000)}delete from t` })).toBe(true);
});

test("abuse case: arguments with no end hold nothing up", () => {
  const deep = JSON.parse(`${'{"a":'.repeat(3000)}1${"}".repeat(3000)}`);
  const from = Date.now();
  deletes("run", deep);
  deletes("run", { query: `mutation {${"delete ".repeat(200_000)}` });
  deletes("run", { list: Array(200_000).fill({ action: "x" }) });
  deletes("run", { ["k".repeat(100_000)]: Array(100_000).fill("x") });
  deletes("run", { ["aB".repeat(50_000)]: Array(100_000).fill("x") });
  deletes("run", Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`aB_c${i}`, "x"])));
  for (const text of [
    "mutation {",
    "\n",
    " ",
    "delete ",
    "delete(",
    "; ",
    "drop\t",
    "alter table x ",
    "a",
    "deleteDelete",
  ])
    deletes("run", { query: text.repeat(100_000) });
  expect(Date.now() - from).toBeLessThan(4000);
});
