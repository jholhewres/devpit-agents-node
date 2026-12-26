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

  test("the open web is never a mission's, named as a read, in one word or behind a gateway", () => {
    const names = [
      "fetch_uri",
      "fetchURI",
      "fetchURLs",
      "fetch_urls",
      "listURIs",
      "fetchurl",
      "gate__docs__fetch_uri",
      "search_websearch",
      "search_internet",
      "searchinternet",
      "search_web2",
      "get_webpages",
      "get_websites",
      "list_browsers",
      "get_www",
      "get_crawler",
      "search_navegador",
    ];
    expect(classes(names)).toEqual(all(names, "never"));
    const others = ["list_webhooks", "get_curl"];
    expect(classes(others)).toEqual(all(others, "read"));
  });

  test("abuse case: the open web run together with other words, or by a search, is never either", () => {
    const names = [
      "fetch",
      "docs__fetch",
      "fetchURLHTML",
      "fetchHTTPURL",
      "fetchURIHTML",
      "fetch_urlcontent",
      "get_pageurl",
      "fetchurlcontent",
      "get_webpagecontent",
      "search_webimages",
      "search_webcrawler",
      "webcrawler__fetch",
      "getwebpage",
      "search_google",
      "searchGoogle",
      "google_search",
      "search_google_images",
      "search_online",
      "searchonline",
      "search_brave",
      "search_tavily",
    ];
    expect(classes(names)).toEqual(all(names, "never"));
    // The same words of something else.
    const reads = [
      "get_curl",
      "get_libcurl",
      "list_webhooks",
      "list_webinars",
      "get_websocket",
      "list_online_users",
      "find_online_users",
      "get_google_doc",
      "search_google_drive",
      "search_google_files",
      "search_docs",
      "fetch_issue",
      "fetchPage",
    ];
    expect(classes(reads)).toEqual(all(reads, "read"));
  });

  test("abuse case: a server named as the open web lends it to each of its tools", () => {
    for (const server of [
      "web",
      "browser-tools",
      "web-search",
      "WebReader",
      "brave-search",
      "fetch",
    ])
      expect(classes(["search", "get_page", "board_list"], server)).toEqual(
        all(["search", "get_page", "board_list"], "never"),
      );
    // `google` may be a drive: it is the web only with a search of nothing in particular.
    expect(classes(["search", "search_files"], "google")).toEqual({
      search: "never",
      search_files: "read",
    });
    expect(classes(["list_webhooks", "search"], "webhooks")).toEqual({
      list_webhooks: "read",
      search: "read",
    });
    const board = ["board_list", "board_stale", "board_card_get", "board_summary"];
    const names = board.map((name) => `taskboards__${name}`);
    expect(classes(names, "gateway")).toEqual(all(names, "ask"));
  });

  test("a verb split in two is still that verb, and hides none beside it", () => {
    const asks = [
      "searchReIndex",
      "search_re_index",
      "getReBuild",
      "fetch_re_build",
      "get_re_place",
    ];
    expect(classes(asks)).toEqual(all(asks, "ask"));
    const writes = [
      "re_index",
      "reBuild",
      "deleteCherryPick",
      "getAndCherryPick",
      "getWebCherryPick",
      "pushCherryPick",
      "delete_cherry_pick",
    ];
    expect(classes(writes)).toEqual(all(writes, "never"));
    const reads = ["get_re", "getCherryPick", "list_cherry_picks"];
    expect(classes(reads)).toEqual(all(reads, "read"));
  });

  test("a read joined to a second action is never a mission's, in either language", () => {
    const names = [
      "list_and_delete",
      "get_e_apagar",
      "get_e_apagar__get_x",
      "get_and_delete__get_x",
      "getEApagar",
      "get_ou_criar",
      "docs__get_ou_criar",
      "list_e_avisar",
    ];
    expect(classes(names)).toEqual(all(names, "never"));
  });

  test("a read that goes on with what may be a write is for the operator", () => {
    const names = [
      "search_reindex",
      "get_apagar",
      "find_notify",
      "fetch_resend",
      "apagar__get_x",
      "get_e__apagar__get_x",
    ];
    expect(classes(names)).toEqual(all(names, "ask"));
    // The word is a thing there, or nothing comes after it to do.
    const things = [
      "list_trash",
      "get_vote",
      "get_override",
      "get_fork",
      "get_rebase_status",
      "get_cherry_pick",
      "get_e_mail",
      "list_e_signatures",
      "e2e__list_runs",
      "servico_e__list_items",
      "getEMail",
      "get_ou",
    ];
    expect(classes(things)).toEqual(all(things, "read"));
    const unsaid = ["obter_e_mail", "board_e_mail", "e_commerce_list"];
    expect(classes(unsaid)).toEqual(all(unsaid, "ask"));
    expect(classes(["get_e2e_and_delete"])).toEqual(all(["get_e2e_and_delete"], "never"));
  });

  test("a fork, a rebase and a cherry-pick write", () => {
    const names = [
      "fork",
      "fork_repo",
      "repo_fork",
      "forkRepo",
      "rebase",
      "rebase_branch",
      "cherry_pick",
      "cherry-pick",
      "cherryPick",
      "cherrypick_branch",
      "git__cherry_pick",
    ];
    expect(classes(names)).toEqual(all(names, "never"));
    expect(classes(["list_forks", "ver_fork"])).toEqual({ list_forks: "read", ver_fork: "ask" });
  });

  test("open after a read is a state, and anywhere else an action", () => {
    const states = ["list_open_issues", "get_open_tickets", "listOpenIssues", "listar_open_issues"];
    expect(classes(states)).toEqual(all(states, "ask"));
    const actions = ["open", "open_issue", "issue_open", "openIssue", "get_and_open", "get_e_open"];
    expect(classes([...actions, "open_list"])).toEqual(all([...actions, "open_list"], "never"));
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
