/**
 * What the names of other MCP servers' tools say they do. In a file of its own, with nothing
 * imported: the guard, which runs before every tool call of a session, loads it too.
 */

/** What a tool that changes something is called by, whatever its server says of it. */
export const CHANGES = new Set(
  `accept activate add answer append apply approve archive assign attach authenticate authorize ban batch block bulk
  book buy call cancel change charge checkout clear click clone close comment commit complete
  configure connect convert copy create deactivate decline delete deploy destroy disable disconnect
  dismiss drag drop duplicate edit empty enable erase eval evaluate exec execute fill finish forget
  generate grant handoff import increment insert install invite invoke issue join kill launch leave link lock
  login logout mark merge message migrate modify mount move mutate mute navigate open patch pause pay pin place play post
  press propose provision publish purchase purge push put react reassign reboot refund register reject release remove rename
  reopen replace reply reset resolve restart restore resume retry revoke rollback rotate run save scale schedule sell send
  set share sign spawn start stop store submit subscribe swap switch sync tap terminate toggle
  transfer transition trigger truncate type unarchive unlink unlock unpin unpublish unsubscribe update upgrade upload
  upsert wipe withdraw write`.split(/\s+/),
);

/** Of those, the ones that also name a thing: `get_issue` changes none. */
export const THINGS = new Set(
  "answer batch block book bulk charge comment commit import issue link merge message order place post purchase push reply release run scale share store submit transfer trigger type".split(
    " ",
  ),
);
export const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;
/** A second thing it does, or the open web, where what was read could leave. */
const MORE = /^(?:and|or|then|url|urls|web|webpage|website|browser|http|https)$/;

export const wordsOf = (tool: string, apart = /[^a-z]+/) =>
  tool
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, end, next, last) =>
      last ? `${last}_` : `${end}_${next}`,
    )
    .toLowerCase()
    .split(apart)
    .filter(Boolean);

/** Whether a word of a tool's name, given without its server, says that it changes something. */
export function saysChanges(tool: string): boolean {
  const words = wordsOf(tool);
  // `find_and_run` does both.
  const looks = LOOKS.test(words[0] ?? "") && !words.includes("and");
  return words.some((word) => CHANGES.has(word) && !(looks && THINGS.has(word)));
}

/**
 * The server and the tool in `mcp__SERVER__TOOL`: the server's name goes up to the first `__`,
 * and the tool's own may have more, as one behind a gateway does (`mail__read`). No part is empty.
 */
export function missionToolParts(name: string): { server: string; tool: string } | undefined {
  const [prefix, server, ...tool] = name.split("__");
  if (prefix !== "mcp" || !server || !tool.length || tool.includes("")) return undefined;
  return { server, tool: tool.join("__") };
}

/** Servers no mission may use: devpit's own, and the connections'. */
export const NOT_FOR_MISSIONS = /^(?:devpit|run|composio.*)$/i;

/** The same, only for a name a mission may hold: one exact tool of a server it may use. */
export function missionToolOf(name: string): { server: string; tool: string } | undefined {
  const parts = missionToolParts(name);
  return parts &&
    /^[A-Za-z0-9_-]{1,64}$/.test(parts.server) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(parts.tool) &&
    !NOT_FOR_MISSIONS.test(parts.server)
    ? parts
    : undefined;
}

const ownName = (tool: string) => tool.split("__").at(-1) ?? "";

/**
 * Whether a tool of the CLI's own servers is named as one that only reads (`mcp__SERVER__TOOL`).
 * Behind a gateway its own name says it, not what is before it (`search__rebuild` is no search),
 * and nothing before it may write.
 * Not enough by itself for a mission: `missionToolClass` is what decides there.
 */
export function namedAsRead(name: string): boolean {
  const tool = missionToolOf(name)?.tool;
  if (!tool) return false;
  const parts = tool.split("__").map((part) => wordsOf(part, /[^a-z0-9]+/));
  const [first = ""] = parts.pop() ?? [];
  return (
    LOOKS.test(first) &&
    !wordsOf(tool, /[^a-z0-9]+/).some((word) => MORE.test(word)) &&
    !parts.flat().some((word) => CHANGES.has(word))
  );
}

/*
 * The words below hold for missions alone. A session asks its person about each call, and a
 * mission runs with nobody there: more is refused to it.
 */

/** Writes that `CHANGES` does not have: more of them, and in Portuguese. */
const MISSION_CHANGES = new Set(
  `ack acknowledge bind cherrypick decrypt demote detach discard dispatch emit encrypt enqueue escalate expire
  flush follow fork impersonate notify overwrite override promote rebase rebuild recompute reconfigure recreate redeploy redo
  regenerate reimport reindex reinstall renew reprocess rerun resend reserve resubmit resync
  shutdown snooze trash unassign unblock undelete undo unfollow uninstall unmark unmute unshare
  untrash vote
  abrir adicionar adiciona agendar alterar altera anexar apagar apaga aprovar arquivar assinar ativar atribuir
  atualizar atualiza bloquear cadastrar cancelar cancela clonar comentar comprar conceder concluir configurar confirmar
  confirma convidar copiar criar cria definir delegar deletar deleta desabilitar desarquivar desativar desbloquear
  desfazer desmarcar desvincular duplicar editar edita encerrar enviar envia excluir exclui executar executa fechar
  finalizar gerar gravar grava habilitar importar incluir iniciar inserir insere instalar lancar lanca liberar limpar
  marcar mesclar mover mudar muda notificar pagar parar pausar postar preparar propor publicar publica pular
  reabrir registrar reiniciar rejeitar remover renomear responder restaurar resetar reverter revogar rodar salvar salva
  sincronizar substituir subir transferir trocar vender vincular zerar`.split(/\s+/),
);
/** Of those, the ones that are a thing after a verb that reads: `list_trash` empties none. */
const MISSION_THINGS = new Set("cherrypick fork override rebase snooze trash vote".split(" "));
/**
 * Verbs that, after one that reads, may as well be what is read or its state: `get_update_log`,
 * `list_open_issues`.
 */
const MAY_BE_READ = new Set(
  "call change cherrypick fork invite lock open rebase schedule start stop update upgrade".split(
    " ",
  ),
);
/** Reads in Portuguese. They only make such a word doubtful: no tool is a read for them. */
const LOOKS_PT =
  /^(?:buscar|consultar|contar|exibir|ler|listar|mostrar|obter|pesquisar|procurar|ver)$/;
/** A second thing it does. */
const SECOND = /^(?:and|or|then|e|ou)$/;
/** What is of the open web right after `web`, as in `webpagecontent`: a `webhook` is not. */
const WEB_THING =
  "(?:page|site|content|image|img|photo|video|news|result|crawl|scrap|search|fetch|read|brows|text|data|doc|link|html|url|archive|article|answer|quer|surf|find|lookup|research|extract)";
/**
 * The open web, where what was read could leave: alone, or run together with what is beside it
 * (`fetchurl`, `urlhtml`, `pageurl`). `curl` only ends like one.
 */
const OPEN_WEB = new RegExp(
  [
    "^(?:web|www|navegar|navegador(?:es)?)s?$",
    `^web${WEB_THING}`,
    "^(?:https?|url|internet|crawl|scrap(?:e|ing)|brows(?:e|ing))",
    "^uri(?:s|html|https?|contents?|text|data|page)?$",
    "^(?!curls?$|libcurl$).*(?:url|webpage|website)s?$",
    `^(?:browse|crawl|fetch|find|get|list|load|lookup|open|query|read|scrape|search|visit)(?:https?|uri|url|internet|online|webs?$|web${WEB_THING})`,
    // Services that search or open the web for whoever calls them.
    "^(?:bing|ddg|duckduckgo|firecrawl|searxng?|serp|serpapi|tavily)$",
    "^(?:search|browse)(?:google|bing|yahoo|brave)$|^(?:google|bing|yahoo|brave)search$",
  ].join("|"),
);
/** Verbs that look for something: beside one, the names below are the web too. */
const SEARCHES = /^(?:browse|buscar|fetch|find|lookup|pesquisar|procurar|query|research|search)$/;
const BY_SEARCH = /^(?:brave|exa|google|kagi|online|perplexity|yahoo|yandex)$/;
/** But for what they come before here: a service of the operator's own, or who is there now. */
const NOT_BY_SEARCH: Record<string, RegExp> = {
  google:
    /^(?:ads?|analytics|calendars?|chats?|classroom|cloud|contacts?|docs?|documents?|drives?|files?|forms?|groups?|keep|mails?|meet|photos|sheets?|slides?|tasks?|workspace)$/,
  online: /^(?:agents?|computers?|devices?|hosts?|members?|nodes?|people|players?|status|users?)$/,
};

/** Whether these words, of a tool's name or its server's, say that it reaches the open web. */
const reachesWeb = (words: string[]) =>
  words.some((word, at) => {
    const [before = "", next = ""] = [words[at - 1], words[at + 1]];
    return BY_SEARCH.test(word)
      ? (SEARCHES.test(before) || SEARCHES.test(next)) && !NOT_BY_SEARCH[word]?.test(next)
      : OPEN_WEB.test(word);
  });

const changes = (word: string) => CHANGES.has(word) || MISSION_CHANGES.has(word);

/**
 * The words of a mission's tool: `pageURLs` ends in one, not in `UR` and `Ls`. A verb that was
 * split is put together again once all the others are apart, so that it hides none beside it:
 * `getAndCherryPick` keeps its `and`, and `searchReIndex` has its `reindex`.
 */
function missionWords(tool: string): string[] {
  const whole: string[] = [];
  const words = wordsOf(
    tool
      .replaceAll("URLs", "Urls")
      .replaceAll("URIs", "Uris")
      // `e2e` tests join nothing.
      .replace(/(^|[^a-z0-9])e2e(?![a-z0-9])/gi, "$1")
      // `getEApagar`: a letter by itself is a word too.
      .replace(/([a-z0-9])E(?=[A-Z][a-z])(?!Mails?(?![a-z]))/g, "$1_E_"),
  );
  for (const word of words) {
    const before = whole.at(-1) ?? "";
    const joined = before + word;
    const split = joined === "cherrypick" || (before === "re" && changes(joined));
    if (split) whole.pop();
    whole.push(split ? joined : word);
  }
  return whole;
}

/** Whether a tool named as a read goes on with a word that may be a write. */
const mayWriteToo = (words: string[]) =>
  words.some((word) =>
    MISSION_CHANGES.has(word)
      ? !MISSION_THINGS.has(word)
      : // One that was split, as `re_place`: whole, `saysChanges` had it already.
        CHANGES.has(word) && !THINGS.has(word),
  );

/** What an `e` before it makes a thing of, and not a second action. */
const E_THING = /^(?:mails?|commerce|signatures?)$/;
const joins = (words: string[], at: number) =>
  SECOND.test(words[at] ?? "") && !(words[at] === "e" && E_THING.test(words[at + 1] ?? ""));

/** Whether it joins a second action to the first, as `get_e_apagar` does. */
const actsTwice = (words: string[]) =>
  // `get_ou` has nothing after it to do.
  words.some((_, at) => at + 1 < words.length && joins(words, at));

/**
 * What a mission may do with a tool of the CLI's own servers, which runs with the operator's own
 * login (`mcp__SERVER__TOOL`):
 * - `read`: its name says that it only reads.
 * - `ask`: its name does not say whether it changes anything, or begins as a read and goes on
 *   with a word that may be a write (`search_reindex`). Only with the operator's approval of
 *   that very name (`nanobot.mission_tools`).
 * - `never`: its name or its server's says that it reaches the open web, its name says that it
 *   writes or does a second thing, or it is no name of a tool a mission may have. No approval is
 *   good for it.
 */
export type MissionToolClass = "read" | "ask" | "never";

/** The one rule for that, for the node and the cloud. */
export function missionToolClass(name: string): MissionToolClass {
  const parts = missionToolOf(name);
  // The connectors of the operator's account at Claude are no servers of theirs.
  if (!parts || /^claude_ai_/i.test(parts.server)) return "never";
  const { tool } = parts;
  const words = missionWords(tool);
  // What is before its own name is a service's: a verb there says nothing of this tool.
  const own = missionWords(ownName(tool));
  const server = missionWords(parts.server);
  // Before anything that could let it go: a read of the open web is no less one, whether its own
  // name says it or its server's. A `fetch` of nothing in particular takes an address.
  if (reachesWeb(words) || reachesWeb(server) || [own, server].some((of) => `${of}` === "fetch"))
    return "never";
  // `google` alone may be a drive; with a `search` of nothing in particular it is the web.
  if (own.length === 1 && reachesWeb([...server, ...own])) return "never";
  if (namedAsRead(name) && !saysChanges(tool)) {
    if (tool.split("__").some((part) => actsTwice(missionWords(part)))) return "never";
    return mayWriteToo(words) ? "ask" : "read";
  }
  if (words.some((_, at) => joins(words, at))) return "never";
  const looks = LOOKS.test(own[0] ?? "") || LOOKS_PT.test(own[0] ?? "");
  const doubtful = (word: string) => looks && (THINGS.has(word) || MAY_BE_READ.has(word));
  return own.some((word) => (CHANGES.has(word) || MISSION_CHANGES.has(word)) && !doubtful(word))
    ? "never"
    : "ask";
}
