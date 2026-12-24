/**
 * What the names of other MCP servers' tools say they do. In a file of its own, with nothing
 * imported: the guard, which runs before every tool call of a session, loads it too.
 */

/** What a tool that changes something is called by, whatever its server says of it. */
const CHANGES = new Set(
  `accept activate add answer append apply approve archive assign attach authenticate authorize ban batch block bulk
  book buy call cancel change charge checkout clear click clone close comment commit complete
  configure connect convert copy create deactivate decline delete deploy destroy disable disconnect
  dismiss drag drop duplicate edit empty enable erase eval evaluate exec execute fill finish forget
  generate grant handoff import increment insert install invite invoke issue join kill launch leave link lock
  login logout mark merge message migrate modify mount move mutate mute navigate open patch pause pay pin place play post
  press propose provision publish purchase purge push put react reassign reboot refund register reject release remove rename
  reopen replace reply reset resolve restart restore resume retry revoke rollback rotate run save scale schedule sell send
  set share sign spawn start stop store submit subscribe swap switch sync tap terminate toggle
  transfer transition trigger truncate type unarchive unlink unlock unpin unsubscribe update upgrade upload
  upsert wipe withdraw write`.split(/\s+/),
);

/** Of those, the ones that also name a thing: `get_issue` changes none. */
const THINGS = new Set(
  "answer batch block book bulk charge comment commit import issue link merge message order place post purchase push reply release run scale share store submit transfer trigger type".split(
    " ",
  ),
);
const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;
/** A second thing it does, or the open web, where what was read could leave. */
const MORE = /^(?:and|or|then|url|urls|web|webpage|website|browser|http|https)$/;

const wordsOf = (tool: string, apart = /[^a-z]+/) =>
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

/** The same, only for a name a mission may hold: one exact tool of a server it may use. */
export function missionToolOf(name: string): { server: string; tool: string } | undefined {
  const parts = missionToolParts(name);
  return parts &&
    /^[A-Za-z0-9_-]{1,64}$/.test(parts.server) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(parts.tool) &&
    !/^(?:devpit|run|composio.*)$/i.test(parts.server)
    ? parts
    : undefined;
}

const ownName = (tool: string) => tool.split("__").at(-1) ?? "";

/**
 * Whether a tool of the CLI's own servers is named as one that only reads (`mcp__SERVER__TOOL`).
 * Behind a gateway its own name says it, not what is before it: `search__rebuild` is no search.
 * Not enough by itself for a mission: `missionToolClass` is what decides there.
 */
export function namedAsRead(name: string): boolean {
  const tool = missionToolOf(name)?.tool;
  if (!tool) return false;
  const [first = ""] = wordsOf(ownName(tool), /[^a-z0-9]+/);
  return LOOKS.test(first) && !wordsOf(tool, /[^a-z0-9]+/).some((word) => MORE.test(word));
}

/*
 * The words below hold for missions alone. A session asks its person about each call, and a
 * mission runs with nobody there: more is refused to it.
 */

/** Writes that `CHANGES` does not have: more of them, and in Portuguese. */
const MISSION_CHANGES = new Set(
  `ack acknowledge bind cherrypick decrypt demote detach discard dispatch emit encrypt enqueue escalate expire
  flush follow fork impersonate notify overwrite override promote rebase rebuild recreate redo regenerate reindex renew resend reserve
  shutdown snooze trash unassign unblock undelete undo unfollow uninstall unmark unmute unpublish unshare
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
/** The open web, where what was read could leave; also written as one word with its verb. */
const OPEN_WEB =
  /^(?:(?:browse|fetch|get|open|read|search)?(?:url|uri|web|webpage|website|internet)s?|https?|www|brows(?:e|er|ers|ing)|crawl(?:er|ers|ing)?|scrap(?:e|er|ers|ing)|web(?:browser|fetch|reader|scraper|search)|navegador(?:es)?)$/;

/** The words of a mission's tool: `pageURLs` ends in one, not in `UR` and `Ls`. */
const missionWords = (tool: string) =>
  wordsOf(
    tool
      .replaceAll("URLs", "Urls")
      .replaceAll("URIs", "Uris")
      .replace(/cherry[_-]?pick/gi, "cherrypick")
      // `getEApagar`: a letter by itself is a word too.
      .replace(/([a-z0-9])E(?=[A-Z][a-z])(?!Mails?(?![a-z]))/g, "$1_E_"),
  );

/** Whether a tool named as a read says, after that, that it does something else too. */
function readsAndMore(words: string[]): boolean {
  return words.some((word, at) => {
    if (MISSION_CHANGES.has(word)) return !MISSION_THINGS.has(word);
    // `get_ou` has nothing after it to do, and an `e_mail` is a thing.
    const next = words[at + 1];
    return SECOND.test(word) && next !== undefined && !(word === "e" && /^mails?$/.test(next));
  });
}

/**
 * What a mission may do with a tool of the CLI's own servers, which runs with the operator's own
 * login (`mcp__SERVER__TOOL`):
 * - `read`: its name says that it only reads.
 * - `ask`: its name does not say whether it changes anything, or begins as a read and goes on
 *   with a word that may be a write (`search_reindex`). Only with the operator's approval of
 *   that very name (`nanobot.mission_tools`).
 * - `never`: its name reaches the open web, says that it writes or does a second thing, or it is
 *   no name of a tool a mission may have. No approval is good for it.
 */
export type MissionToolClass = "read" | "ask" | "never";

/** The one rule for that, for the node and the cloud. */
export function missionToolClass(name: string): MissionToolClass {
  const parts = missionToolOf(name);
  // The connectors of the operator's account at Claude are no servers of theirs.
  if (!parts || /^claude_ai_/i.test(parts.server)) return "never";
  const { tool } = parts;
  const words = missionWords(tool);
  // Before anything that could let it go: a read of the open web is no less one.
  if (words.some((word) => OPEN_WEB.test(word))) return "never";
  // What is before its own name is a service's: a verb there says nothing of this tool.
  const own = missionWords(ownName(tool));
  if (namedAsRead(name) && !saysChanges(tool)) return readsAndMore(own) ? "ask" : "read";
  if (words.some((word) => SECOND.test(word))) return "never";
  const looks = LOOKS.test(own[0] ?? "") || LOOKS_PT.test(own[0] ?? "");
  const doubtful = (word: string) => looks && (THINGS.has(word) || MAY_BE_READ.has(word));
  return own.some((word) => (CHANGES.has(word) || MISSION_CHANGES.has(word)) && !doubtful(word))
    ? "never"
    : "ask";
}
