const EN = {
  connected: "Connected",
  sessions: (n: number) => `${n} open ${n === 1 ? "session" : "sessions"}`,
  offline: "Offline",
  stopped: "Stopped",
  unpaired: "Not paired",
  missing: "Not installed",
  open: "Open",
  web: "Open devpit Agents",
  start: "Start the node",
  stop: "Pause the node",
  restart: "Restart the node",
  autostart: "Start with the computer",
  quit: "Quit",
  quitAsk: "Keep the node running?",
  quitTell: "Without it your agents do not work on this computer. Open sessions stay.",
  keep: "Keep it running",
  stopToo: "Stop it too",
  cancel: "Cancel",
  installAsk: "Install the devpit Agents node?",
  installTell: "It runs your agents on this computer. It goes in your account only.",
  install: "Install",
  failed: "That did not work",
};
export type Words = typeof EN;
const PT: Words = {
  connected: "Conectado",
  sessions: (n) => `${n} ${n === 1 ? "sessão aberta" : "sessões abertas"}`,
  offline: "Sem conexão",
  stopped: "Parado",
  unpaired: "Não pareado",
  missing: "Não instalado",
  open: "Abrir",
  web: "Abrir o devpit Agents",
  start: "Iniciar o nó",
  stop: "Pausar o nó",
  restart: "Reiniciar o nó",
  autostart: "Iniciar com o computador",
  quit: "Sair",
  quitAsk: "Manter o nó rodando?",
  quitTell: "Sem ele, seus agentes não trabalham neste computador. As sessões abertas continuam.",
  keep: "Manter rodando",
  stopToo: "Parar também",
  cancel: "Cancelar",
  installAsk: "Instalar o nó do devpit Agents?",
  installTell: "É ele que roda seus agentes neste computador. Fica só na sua conta.",
  install: "Instalar",
  failed: "Não deu certo",
};

/** In the desktop's own language, as the first of these says it. */
export function wordsFor(env: Record<string, string | undefined>): Words {
  const lang = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  return /^pt/i.test(lang) ? PT : EN;
}
