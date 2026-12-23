import { describe, expect, test } from "bun:test";
import { type MissionToolClass, missionToolClass } from "@devpit/protocol";

const classes = (names: string[], server = "gate") =>
  Object.fromEntries(names.map((name) => [name, missionToolClass(`mcp__${server}__${name}`)]));
const all = (names: string[], as: MissionToolClass) =>
  Object.fromEntries(names.map((name) => [name, as]));

describe("what the name of a tool of the CLI's own servers says", () => {
  test("a read by both of the rules a mission had is still one", () => {
    const names = [
      "getIssue",
      "list_boards",
      "tracker__getUser",
      "a__b__list_boards",
      "get_issue",
      "search_comment",
      "fetchPage",
      "GET_ISSUE",
      "query",
      "list-boards",
      // A word that is new to the list of a mission takes away none it had.
      "list_trash",
    ];
    expect(classes(names)).toEqual(all(names, "read"));
  });

  test("a name that does not say whether it changes anything is for the operator", () => {
    const names = [
      "taskboards__board_list",
      "taskboards__board_stale",
      "taskboards__board_card_get",
      "taskboards__board_summary",
      "boardList",
      "BOARD_LIST",
      "BoardSummary",
      "whoami",
      "listar_notas",
      "resumo_semanal",
      // Read first, with a word that is also a thing.
      "get_update_log",
      "listSchedule",
      "ver_issue",
      // Only what is before the tool's own name writes.
      "release__list_items",
      "post__search",
      "tracker__getIssue",
      "delete__get_issue",
      "delete__board_list",
      "x__9",
    ];
    expect(classes(names)).toEqual(all(names, "ask"));
  });

  test("a verb that writes, a second action or the open web is never a mission's", () => {
    const names = [
      "trash",
      "board_card_trash",
      "cardTrash",
      "apagar",
      "apagar_nota",
      "salvar",
      "salvarNota",
      "lancar",
      "lancar_nota",
      "confirmar_envio",
      "mudar_estado",
      "move",
      "taskboards__board_card_move",
      "BOARD_CARD_MOVE",
      "createIssue",
      "CreateIssue",
      "DELETE",
      "executeRead",
      "board_card_comment",
      "delete2",
      "search__index_rebuild",
      "get__delete",
      "find_and_run",
      "getOrCreateIssue",
      "list_then_go",
      "listar_e_avisar",
      "buscar_ou_avisar",
      "fetch_url",
      "fetchURL",
      "pageURLs",
      "webReader",
      "web__search",
      "open_browser",
      "browser_state",
      "webfetch",
    ];
    expect(classes(names)).toEqual(all(names, "never"));
  });

  test("abuse case: a malformed name, or a server a mission never has, is never a mission's", () => {
    for (const name of [
      "",
      "Bash",
      "mcp__gate",
      "mcp__gate__",
      "mcp____get_issue",
      "mcp__gate__*",
      "mcp__*__get_issue",
      "mcp__gate__get_issue__",
      "mcp__gate____get_issue",
      "mcp__gate__get_issue,Bash",
      "mcp__gate__get issue",
      "mcp__gate__get_issue\n",
      "mcp__gate__g\u0435t_issue",
      "MCP__gate__get_issue",
      ` mcp__gate__get_issue`,
      `mcp__${"x".repeat(65)}__get_issue`,
      `mcp__gate__get_${"x".repeat(130)}`,
      "mcp__devpit__get_issue",
      "mcp__DevPit__get_issue",
      "mcp__run__get_issue",
      "mcp__composio__get_issue",
      "mcp__composio_x__board_list",
      "mcp__claude_ai_Mail__get_issue",
      "mcp__claude_ai_Mail__board_list",
    ])
      expect([name, missionToolClass(name)]).toEqual([name, "never"]);
  });
});
