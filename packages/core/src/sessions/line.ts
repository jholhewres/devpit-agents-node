/** How a command is joined to the one before it; nothing for the first. */
export type Joined = "&&" | "||" | ";" | "|" | undefined;
export type Part = { text: string; by: Joined };

/** More commands than one line of reads has; each costs a look at the files it names. */
const MAX_PARTS = 16;

/**
 * One piece of a line: blanks, a quoted text, a discarded or joined error
 * output, what separates two commands, or plain letters. Nothing else is read.
 */
const PIECE =
  /([ \t]+)|('[^']*'|"[^"$`\\]*")|(2>(?:&1|\/dev\/null)(?=[ \t\n;|]|$))|(&&|\|\||[;|\n])|([^ \t\n'";&|`$<>(){}\\~*?[\]!#\r]+)/y;

/**
 * The commands a line joins, or nothing when any of it is not read with
 * certainty. Each still has to be read as a plain command by itself.
 */
export function partsOf(line: string): Part[] | undefined {
  // zsh may be set to read `''` inside quotes as one quote: where a text ends is then another place.
  if (/[^ \t]''|''[^ \t]/.test(line)) return undefined;
  const parts: Part[] = [];
  let text = "";
  let by: Joined;
  for (let at = 0; at < line.length; at = PIECE.lastIndex) {
    PIECE.lastIndex = at;
    const m = PIECE.exec(line);
    if (!m) return undefined;
    const [piece, , , errors, separator] = m;
    if (errors !== undefined) {
      // Joined to a word before it, it is another one.
      if (!/[ \t]$/.test(text)) return undefined;
      text += " ";
    } else if (separator === undefined) text += piece;
    else if (text.trim() === "") {
      // A line may go on after a separator, or be empty.
      if (separator !== "\n") return undefined;
    } else {
      if (parts.push({ text, by }) >= MAX_PARTS) return undefined;
      text = "";
      by = separator === "\n" ? ";" : (separator as Joined);
    }
  }
  if (text.trim() !== "") parts.push({ text, by });
  else if (by !== ";") return undefined;
  return parts;
}
