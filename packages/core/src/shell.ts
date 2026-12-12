/** Where something is in a text: from its first character to just past its last. */
export type Span = [from: number, to: number];

/** A command as a shell reads it, by where each thing is. */
export type ShellReading = {
  /** What runs, or decides what does: programs and operators. Never an argument. */
  runs: Span[];
  /** What is in quotes or in a comment. */
  quoted: Span[];
  /** The texts after a line with `<<` that are no shell's to run. */
  inputs: Span[];
  /** Each `$(…)`, `<(…)` and backtick, whole. */
  nested: Span[];
  /** Where the word that goes on at `at`, outside quotes, ends. */
  wordEnd: (at: number) => number;
};

const SPACE = /[ \t\r]/;
const OPERATOR = /[;&|<>()\n]/;
/** Words that stand before a program: it comes after them, and after their flags. */
const BEFORE =
  /^(?:sudo|doas|env|exec|command|builtin|coproc|nohup|nice|ionice|time|timeout|stdbuf|setsid|xargs|watch|noglob|if|then|elif|else|while|until|do|!|\{)$/;
const ASSIGNS = /^[A-Za-z_]\w*(?:\[[^\]\s]*\])?\+?=/;
/** A shell, by its name or by one that cannot be told: what it is given is a command. */
const SHELL = /(?:^|\/)(?:(?:ba|da|z|k|fi|a)?sh|su|runuser|script|dev\/stdin)$|[$`]/;
/** Programs whose arguments are commands. */
const RUNS_WORDS = /^(?:eval|ssh|trap|watch|parallel)$/;
/** A command in a command in a command; past it, the text of one is an argument. */
const MAX_INSIDE = 2;
/** Nested deeper than this, all that is left is taken as what runs. */
const MAX_DEPTH = 12;

/**
 * Reads a command as a shell would: well enough to tell a program from an
 * argument, so that nothing which runs is taken for something else. It runs
 * and expands nothing. Where it cannot tell, it says that the word runs.
 */
export function readShell(text: string): ShellReading {
  const runs: Span[] = [];
  const quoted: Span[] = [];
  const nested: Span[] = [];
  const inputs: Span[] = [];
  let depth = 0;
  let inside = 0;
  /** Off while only the end of a word is looked for. */
  let noting = true;
  const note = (list: Span[], from: number, to: number) => {
    if (noting && to > from) list.push([from, to]);
  };

  const tooDeep = (from: number, end: number) => {
    note(runs, from, end);
    return end;
  };
  /** `$(…)` or `<(…)`, from its opening of `open` characters. */
  function substitution(from: number, open: number, end: number): number {
    note(runs, from, from + open);
    const to = commands(from + open, end, true);
    note(nested, from, to);
    return to;
  }
  function backticks(from: number, end: number): number {
    let close = from + 1;
    while (close < end && text[close] !== "`") close += text[close] === "\\" ? 2 : 1;
    close = Math.min(close, end);
    note(runs, from, from + 1);
    commands(from + 1, close, false);
    note(runs, close, Math.min(close + 1, end));
    note(nested, from, Math.min(close + 1, end));
    return Math.min(close + 1, end);
  }
  /** What expands, at `at`: where it ends, or `at` when nothing does. */
  function expansion(at: number, end: number): number {
    if (text[at] === "`") return backticks(at, end);
    if (text[at] !== "$") return at;
    if (text[at + 1] === "(") return substitution(at, 2, end);
    if (text[at + 1] !== "{") return at;
    if (depth >= MAX_DEPTH) return tooDeep(at, end);
    depth++;
    let i = at + 2;
    while (i < end && text[i] !== "}") i = step(i, end);
    depth--;
    return Math.min(i + 1, end);
  }
  /** Past one character of a word, or past all that it opens. */
  function step(at: number, end: number): number {
    const c = text[at];
    if (c === "\\") return Math.min(at + 2, end);
    if (c === "'" || (c === "$" && text[at + 1] === "'")) {
      const escapes = c === "$";
      let i = at + (escapes ? 2 : 1);
      while (i < end && text[i] !== "'") i += escapes && text[i] === "\\" ? 2 : 1;
      note(quoted, at, Math.min(i + 1, end));
      return Math.min(i + 1, end);
    }
    if (c === '"') {
      const to = Math.min(double(at + 1, end) + 1, end);
      note(quoted, at, to);
      return to;
    }
    const past = expansion(at, end);
    return past > at ? past : at + 1;
  }
  /** Up to the quote that closes, or the end: only what expands is looked into. */
  function double(from: number, end: number, close = '"'): number {
    let i = from;
    while (i < end && text[i] !== close) {
      if (text[i] === "\\") i += 2;
      else i = Math.max(i + 1, expansion(i, end));
    }
    return Math.min(i, end);
  }
  function word(from: number, end: number): number {
    let i = from;
    while (i < end && !SPACE.test(text[i] as string) && !OPERATOR.test(text[i] as string))
      i = step(i, end);
    return i;
  }

  /** The text of a word that is itself a command: `sh -c '…'`. */
  function commandIn(from: number, to: number): void {
    if (!noting || inside >= MAX_INSIDE) return;
    inside++;
    const quote = /["']/.test(text[from] ?? "") && text[to - 1] === text[from] && to - from > 1;
    commands(quote ? from + 1 : from, quote ? to - 1 : to, false);
    inside--;
  }

  type Heredoc = { ends: string; tabs: boolean; plain: boolean };
  /** The texts that follow a line with `<<`, one after the other. */
  function heredocs(from: number, end: number, waiting: Heredoc[], toShell: boolean): number {
    let i = from;
    for (const { ends, tabs, plain } of waiting) {
      const start = i;
      let to = end;
      while (i < end) {
        const eol = text.indexOf("\n", i);
        const stop = eol < 0 || eol > end ? end : eol;
        const line = text.slice(i, stop);
        const here = i;
        i = Math.min(stop + 1, end);
        if ((tabs ? line.replace(/^\t+/, "") : line) !== ends) continue;
        to = here;
        break;
      }
      if (toShell) commands(start, to, false);
      else {
        note(inputs, start, to);
        if (!plain) double(start, to, "");
      }
    }
    return i;
  }

  /** Commands, up to `end` or to the `)` that closes them. */
  function commands(from: number, end: number, closes: boolean): number {
    if (depth >= MAX_DEPTH) return tooDeep(from, end);
    depth++;
    const to = read(from, end, closes);
    depth--;
    return to;
  }
  function read(from: number, end: number, closes: boolean): number {
    let i = from;
    let cases = 0;
    let waiting: Heredoc[] = [];
    /** The next word is a program; the last one was a flag of what stands before it. */
    let program = true;
    let flagged = false;
    /** This line's text is a shell's to run; this command's arguments are commands. */
    let toShell = false;
    let runsWords = false;
    let shellHere = false;
    let last = "";
    const next = () => {
      program = true;
      flagged = false;
      runsWords = false;
      shellHere = false;
      last = "";
    };
    while (i < end) {
      const c = text[i] as string;
      if (SPACE.test(c)) i++;
      else if (c === "\\" && text[i + 1] === "\n") i += 2;
      else if (c === "#") {
        const eol = text.indexOf("\n", i);
        const to = eol < 0 || eol > end ? end : eol;
        note(quoted, i, to);
        i = to;
      } else if (c === "\n") {
        note(runs, i, i + 1);
        i = heredocs(i + 1, end, waiting, toShell);
        waiting = [];
        toShell = false;
        next();
      } else if ((c === "<" || c === ">") && text[i + 1] === "(") i = substitution(i, 2, end);
      else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
        note(runs, i, i + 2);
        i += 2;
        const tabs = text[i] === "-";
        if (tabs) i++;
        while (i < end && SPACE.test(text[i] as string)) i++;
        const to = word(i, end);
        const name = text.slice(i, to);
        waiting.push({ ends: name.replace(/["'\\]/g, ""), tabs, plain: /["'\\]/.test(name) });
        i = to;
      } else if (c === "<" || c === ">") {
        const here = text.startsWith("<<<", i);
        const sign = here ? 3 : text[i + 1] === ">" || text[i + 1] === "&" ? 2 : 1;
        note(runs, i, i + sign);
        i += sign;
        while (i < end && SPACE.test(text[i] as string)) i++;
        // A file, or a text: the program may still come after it.
        const to = word(i, end);
        if (here && toShell) commandIn(i, to);
        i = Math.max(i, to);
      } else if (c === "(") {
        note(runs, i, i + 1);
        i = commands(i + 1, end, true);
        next();
      } else if (OPERATOR.test(c)) {
        note(runs, i, i + 1);
        i++;
        if (c === ")" && closes && !cases) return i;
        next();
      } else {
        const to = Math.max(word(i, end), i + 1);
        const said = text.slice(i, to);
        const before = last;
        last = said;
        if (SHELL.test(program ? said : said.replace(/[$`]/g, ""))) toShell = shellHere = true;
        if (program) {
          const flag = said.startsWith("-");
          if (BEFORE.test(said)) {
            note(runs, i, to);
            flagged = false;
            if (RUNS_WORDS.test(said)) runsWords = true;
          } else if (flag) flagged = true;
          else if (!ASSIGNS.test(said)) {
            if (runsWords) commandIn(i, to);
            else note(runs, i, to);
            if (RUNS_WORDS.test(said)) runsWords = true;
            if (said === "ssh") toShell = true;
            if (said === "case") cases++;
            else if (said === "esac") cases = Math.max(0, cases - 1);
            // What follows a flag may be its value, and what follows `timeout` a time.
            if (!flagged && !/^[\d.]+[smhd]?$/.test(said)) program = false;
            flagged = false;
          }
        } else if (said === "{" || /^-(?:exec|execdir|ok|okdir)$/.test(said)) next();
        else if (runsWords) commandIn(i, to);
        if (shellHere && /^-[A-Za-z]*c$/.test(before)) commandIn(i, to);
        i = to;
      }
    }
    return i;
  }

  commands(0, text.length, false);
  return {
    runs,
    quoted,
    inputs,
    nested,
    wordEnd: (at) => {
      noting = false;
      const to = word(at, text.length);
      noting = true;
      return to;
    },
  };
}
