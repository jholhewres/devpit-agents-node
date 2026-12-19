import { createInterface } from "node:readline/promises";
import { ownConsole } from "@devpit/node-core";
import { isCompiled } from "./install.ts";

const SETUP =
  "https://github.com/jholhewres/devpit-agents-node/releases/latest/download/devpit-agents-setup.exe";

const TEXT = {
  en: `This file is the devpit Agents program, not its installer.

To install devpit Agents, download this file and open it:
  ${SETUP}

Already installed? Open devpit Agents in the Start menu.

Press Enter to close. `,
  pt: `Este arquivo é o programa do devpit Agents, não o instalador.

Para instalar o devpit Agents, baixe este arquivo e abra:
  ${SETUP}

Já instalou? Abra o devpit Agents pelo menu Iniciar.

Aperte Enter para fechar. `,
};

/** Whether somebody opened the program by its icon: its window would close at once, its text unread. */
export const openedByClick = () => process.platform === "win32" && isCompiled() && ownConsole();

/** Says what to open in its place, and stays until it is read. */
export async function tellInstaller(): Promise<number> {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const portuguese = /^pt\b/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
  await ask.question(portuguese ? TEXT.pt : TEXT.en);
  ask.close();
  return 0;
}
