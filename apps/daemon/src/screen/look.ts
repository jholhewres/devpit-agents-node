import { join } from "node:path";
import { readJson, writePrivateFile } from "@devpit/node-core";

export const LANGUAGES = ["en", "pt-BR"] as const;
export const THEMES = ["dark", "light", "system"] as const;

/** The page's language and theme, as chosen on it. */
export type Look = { lang: (typeof LANGUAGES)[number]; theme: (typeof THEMES)[number] };

/** Before a choice, as on the web: the browser's own language and theme do not pick. */
const USUAL: Look = { lang: "en", theme: "dark" };

/** Here and not in the browser: the page has another port, so another origin, each time. */
const fileOf = (home: string) => join(home, "page.json");

/** What is chosen in `value`; the rest, or what this version does not know, is the usual. */
function lookOf(value: unknown): Look {
  const given = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    lang: LANGUAGES.find((lang) => lang === given.lang) ?? USUAL.lang,
    theme: THEMES.find((theme) => theme === given.theme) ?? USUAL.theme,
  };
}

export async function readLook(home: string): Promise<Look> {
  // A file the node refuses costs a choice of colours, never the page.
  return lookOf(await readJson(fileOf(home)).catch(() => undefined));
}

/** Keeps a choice; false when it is none of those the page offers. */
export async function saveLook(home: string, value: unknown): Promise<boolean> {
  const look = lookOf(value);
  const given = value as Partial<Look> | undefined;
  if (look.lang !== given?.lang || look.theme !== given.theme) return false;
  await writePrivateFile(fileOf(home), `${JSON.stringify(look)}\n`);
  return true;
}
