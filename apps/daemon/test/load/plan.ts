/** What a message asks of the fake CLI: so many pieces of so many characters, at a pace. */
export type Plan = {
  pieces: number;
  size: number;
  every: number;
  /** A turn: a tool call every so many pieces. */
  tool?: number;
  /** A session: permission asked before this piece. */
  ask?: number;
};

export const say = (plan: Plan): string =>
  `[[${Object.entries(plan)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ")}]]`;

/** The last plan of a text, which may come wrapped in the node's own words. */
export function planIn(text: string): Plan {
  const said = [...text.matchAll(/\[\[([a-z0-9= ]+)\]\]/g)].at(-1)?.[1] ?? "";
  const values = Object.fromEntries(said.split(" ").map((pair) => pair.split("=")));
  const number = (key: string, or: number) => (values[key] ? Number(values[key]) : or);
  return {
    pieces: number("pieces", 1),
    size: number("size", 20),
    every: number("every", 0),
    ...(values.tool ? { tool: Number(values.tool) } : {}),
    ...(values.ask ? { ask: Number(values.ask) } : {}),
  };
}

/** What it says, piece by piece: each tells its place, so a lost or doubled one shows. */
export const streamed = ({ pieces, size }: Plan): string[] =>
  Array.from({ length: pieces }, (_, i) => `<${i}>`.padEnd(size, "x"));
