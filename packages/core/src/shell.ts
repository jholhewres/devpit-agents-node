/** Where something is in a text: from its first character to just past its last. */
export type Span = [from: number, to: number];

/** A command as a shell reads it, by where each thing is. */
export type ShellReading = {
  /** What runs, or decides what does: programs and operators. Never an argument. */
  runs: Span[];
  /** What is in quotes or in a comment. */
  quoted: Span[];
  /** The texts after a line with `<<` that no shell gets. */
  bodies: Span[];
  /**
   * Nothing in it is given a text to run, all that opens closes, and it has
   * none of what shells read each in its own way: the rest can be relied on.
   */
  plain: boolean;
  /** Each `$(…)`, `<(…)` and backtick, whole. */
  nested: Span[];
  /** Where the word that goes on at `at`, outside quotes, ends. */
  wordEnd: (at: number) => number;
};

const SPACE = /[ \t\r]/;
const OPERATOR = /[;&|<>()\n]/;
/** Words a command may start with that are the shell's own: a command follows. */
const KEYWORD = /^(?:if|then|elif|else|while|until|do|time|!|\{)$/;
/** Programs that start another: it comes after their flags. */
const LAUNCHER =
  /^(?:sudo|doas|gosu|env|exec|command|builtin|coproc|nohup|nice|ionice|time|timeout|stdbuf|unbuffer|setsid|setpriv|xargs|watch|flock|taskset|chroot|unshare|strace|ltrace|npx|bunx|systemd-run|caffeinate|noglob|nocorrect|repeat)$/;
const ASSIGNS = /[A-Za-z_]\w*(?:\[[^\]\n]*\])?\+?=/y;
/** What runs the text it is given. */
const SHELL = /^(?:(?:ba|da|z|k|fi|a)?sh|su|runuser|script|stdin)$/;
/** Programs whose arguments are commands. */
const RUNS_WORDS = /^(?:eval|ssh|trap|watch|parallel)$/;
/** Programs that may run a text they are given, by an argument, a file or their input. */
const TAKES_TEXT =
  /^(?:source|\.|alias|tmux|screen|at|batch|crontab|expect|make|systemctl|python[\d.]*|perl|ruby|node|deno|bun|php|lua|osascript|[gmn]?awk|g?sed|vim?)$/;
/** Escapes of `$'…'` that are read as what they stand for; a text with others is taken as what runs. */
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", "'": "'", '"': '"', "\\": "\\" };
/** A command in a command in a command; past it, all the text of one is taken as what runs. */
const MAX_INSIDE = 2;
/** Nested deeper than this, all that is left is taken as what runs. */
const MAX_DEPTH = 8;

/**
 * Reads a command much as a shell would, to tell a program from an argument.
 * It runs and expands nothing, and where it cannot tell, it says that the word
 * runs. It is no shell: who uses it must stay safe when it is wrong.
 */
export function readShell(text: string, inside = 0): ShellReading {
  const runs: Span[] = [];
  const quoted: Span[] = [];
  const nested: Span[] = [];
  const bodies: Span[] = [];
  let plain = true;
  let depth = 0;
  /** Off while only the end of something is looked for. */
  let noting = true;
  const note = (list: Span[], from: number, to: number) => {
    if (noting && to > from) list.push([from, to]);
  };
  function silent<T>(look: () => T): T {
    const before = noting;
    noting = false;
    const found = look();
    noting = before;
    return found;
  }
  const tooDeep = (from: number, end: number) => {
    note(runs, from, end);
    plain = false;
    return end;
  };
  /** Where something ends, past what closes it; `end` when nothing does. */
  const closed = (at: number, end: number) => {
    if (at >= end) plain = false;
    return Math.min(at + 1, end);
  };

  /** `$(…)` or `<(…)`, from its opening of two characters. */
  function substitution(from: number, end: number): number {
    note(runs, from, from + 2);
    const to = commands(from + 2, end, true);
    if (text[to - 1] !== ")" || to === from + 2) plain = false;
    note(nested, from, to);
    return to;
  }
  function backticks(from: number, end: number): number {
    let close = from + 1;
    while (close < end && text[close] !== "`") close += text[close] === "\\" ? 2 : 1;
    close = Math.min(close, end);
    const to = closed(close, end);
    note(runs, from, from + 1);
    commands(from + 1, close, false);
    note(runs, close, to);
    note(nested, from, to);
    return to;
  }
  /** What expands, at `at`: where it ends, or `at` when nothing does. */
  function expansion(at: number, end: number): number {
    if (text[at] === "`") return backticks(at, end);
    if (text[at] !== "$") return at;
    if (text[at + 1] === "(") return substitution(at, end);
    const close = text[at + 1] === "{" ? "}" : text[at + 1] === "[" ? "]" : undefined;
    if (!close) return at;
    if (close === "]") plain = false;
    if (depth >= MAX_DEPTH) return tooDeep(at, end);
    depth++;
    let i = at + 2;
    while (i < end && text[i] !== close) i = step(i, end);
    depth--;
    return closed(i, end);
  }
  /** Past one character of a word, or past all that it opens. */
  function step(at: number, end: number): number {
    const c = text[at];
    if (c === "\\") return Math.min(at + 2, end);
    if (c === "'" || (c === "$" && text[at + 1] === "'")) {
      const escapes = c === "$";
      let i = at + (escapes ? 2 : 1);
      while (i < end && text[i] !== "'") i += escapes && text[i] === "\\" ? 2 : 1;
      const to = closed(i, end);
      note(quoted, at, to);
      return to;
    }
    if (c === '"') {
      const to = closed(double(at + 1, end), end);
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

  /** A word as what gets it sees it, without its quotes, and where each character was. */
  function unquoted(from: number, to: number): { said: string; places: number[] } {
    let said = "";
    const places: number[] = [];
    const put = (c: string, at: number) => {
      said += c;
      places.push(at);
    };
    let quote = "";
    let i = from;
    while (i < to) {
      const c = text[i] as string;
      const next = text[i + 1] ?? "";
      if (quote === "'" || quote === "$'") {
        if (c === "'") quote = "";
        else if (quote === "$'" && c === "\\") put(ESCAPES[next] ?? next, ++i);
        else put(c, i);
        i++;
      } else if (c === "\\") {
        if (quote && !/["\\$`\n]/.test(next)) put(c, i);
        if (next !== "\n" && i + 1 < to) put(next, i + 1);
        i += 2;
      } else if (c === '"') {
        quote = quote ? "" : c;
        i++;
      } else if (!quote && (c === "'" || (c === "$" && /["']/.test(next)))) {
        quote = c === "'" ? c : next === "'" ? "$'" : next;
        i += c === "'" ? 1 : 2;
      } else {
        // What expands is left as it is written.
        const past = Math.max(
          i + 1,
          silent(() => expansion(i, to)),
        );
        for (; i < past; i++) put(text[i] as string, i);
      }
    }
    return { said, places };
  }
  /** The text of a word that is itself a command: `sh -c '…'`. */
  function commandIn(from: number, to: number): void {
    plain = false;
    if (!noting) return;
    if (inside >= MAX_INSIDE || /\$'(?:[^'\\]|\\['"\\nt])*\\/.test(text.slice(from, to))) {
      note(runs, from, to);
      return;
    }
    const { said, places } = unquoted(from, to);
    for (const [a, b] of readShell(said, inside + 1).runs)
      note(runs, places[a] as number, (places[b - 1] as number) + 1);
  }

  type Heredoc = { ends: string; tabs: boolean; asIs: boolean };
  /** The texts that follow a line with `<<`, one after the other. */
  function heredocs(from: number, end: number, waiting: Heredoc[], toShell: boolean): number {
    let i = from;
    for (const { ends, tabs, asIs } of waiting) {
      const start = i;
      let to = -1;
      while (i < end && to < 0) {
        const eol = text.indexOf("\n", i);
        const stop = eol < 0 || eol > end ? end : eol;
        const line = text.slice(i, stop);
        if ((tabs ? line.replace(/^\t+/, "") : line) === ends) to = i;
        i = Math.min(stop + 1, end);
      }
      // One that never ends may be none at all: what follows is read as commands too.
      if (toShell || to < 0) commands(start, to < 0 ? end : to, false);
      if (to < 0) plain = false;
      else if (!toShell) note(bodies, start, to);
      // The shell that reads the line expands them first, whoever they are for.
      if (!asIs) double(start, to < 0 ? end : to, "");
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
    let waiting: Heredoc[] = [];
    /** Open `case`s, and how many words of the last one's head were read. */
    let cases = 0;
    let head = 0;
    /** Nothing of the command was read yet: the shell's own words count. */
    let start = true;
    /** The next word is a program; the last one was a flag of what stands before it. */
    let program = true;
    let flagged = false;
    /** It is a program only if what the word before it expands to is nothing, or ends a command. */
    let unsure = false;
    /** This line's text is a shell's to run; this command's arguments are commands. */
    let toShell = false;
    let runsWords = false;
    let git = false;
    let last = "";
    const next = () => {
      start = program = true;
      flagged = unsure = runsWords = git = false;
      head = 0;
      last = "";
    };
    const blanks = () => {
      while (i < end && SPACE.test(text[i] as string)) i++;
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
      } else if ((c === "<" || c === ">") && text[i + 1] === "(") i = substitution(i, end);
      else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
        note(runs, i, i + 2);
        i += 2;
        const tabs = text[i] === "-";
        if (tabs) i++;
        blanks();
        const to = word(i, end);
        const sign = text.slice(i, to);
        if (!/^(["']?)\w+\1$/.test(sign)) plain = false;
        waiting.push({ ends: unquoted(i, to).said, tabs, asIs: /["'\\]/.test(sign) });
        i = to;
      } else if (c === "<" || c === ">") {
        const here = text.startsWith("<<<", i);
        const sign = here ? 3 : text[i + 1] === ">" || text[i + 1] === "&" ? 2 : 1;
        note(runs, i, i + sign);
        i += sign;
        blanks();
        // A file, or a text: the program may still come after it.
        const to = word(i, end);
        if (here && toShell) commandIn(i, to);
        i = to;
      } else if (c === "(") {
        note(runs, i, i + 1);
        if (text[i + 1] === "(") plain = false;
        i = commands(i + 1, end, true);
        next();
      } else if (OPERATOR.test(c)) {
        note(runs, i, i + 1);
        i++;
        if (c === ")" && closes && !cases) return i;
        next();
      } else {
        ASSIGNS.lastIndex = i;
        const assigns = program && ASSIGNS.test(text) && ASSIGNS.lastIndex <= end;
        const to = Math.max(word(assigns ? ASSIGNS.lastIndex : i, end), i + 1);
        const said = text.slice(i, to);
        const expands = /[$`]/.test(said);
        // What is left of it when all that expands in it comes to nothing.
        const name = said
          .replace(/^.*(?:[)}`]|\$\w+)/s, "")
          .replace(/["'\\]/g, "")
          .replace(/^.*\//s, "");
        const flag = said.startsWith("-");
        const before = last;
        last = said;
        if (unsure && flag) program = false;
        unsure = false;
        const argument = !program;
        if (SHELL.test(name) || (program && expands)) toShell = true;
        if (toShell || TAKES_TEXT.test(name)) plain = false;
        if (head === 1) head = 2;
        else if (head === 2) head = 3;
        else if (head === 3) {
          if (said === "esac") cases--;
          head = 0;
        }
        if (program && start && said === "case") {
          note(runs, i, to);
          plain = false;
          cases++;
          head = 1;
          program = start = false;
        } else if (program && start && KEYWORD.test(said)) note(runs, i, to);
        else if (program) {
          if (start && said === "esac") cases = Math.max(0, cases - 1);
          start = false;
          if (flag) flagged = true;
          else if (!assigns) {
            if (runsWords) commandIn(i, to);
            else note(runs, i, to);
            if (RUNS_WORDS.test(name)) {
              runsWords = true;
              plain = false;
            }
            if (name === "ssh") toShell = true;
            if (name === "git") git = true;
            // What follows a flag may be its value, and what follows `timeout` a time.
            const starter = LAUNCHER.test(name) || flagged || /^[\d.]+[smhd]?$/.test(said);
            if (!starter) program = false;
            flagged = false;
          }
        } else if (said === "{" || /^-(?:exec|execdir|ok|okdir)$/.test(said)) next();
        else if (runsWords) commandIn(i, to);
        // Whatever the program: only of git is it known to be a setting, which may be a command too.
        if (/^-[A-Za-z]*c$/.test(before)) {
          if (!git) commandIn(i, to);
          else if (/alias|!/.test(said)) tooDeep(i, to);
        }
        // In a command made up in quotes, what expands may be an operator too.
        if (!program && expands && (inside || !argument)) {
          program = unsure = true;
          start = inside > 0;
        }
        i = to;
      }
    }
    return i;
  }

  commands(0, text.length, false);
  return {
    runs,
    quoted,
    nested,
    bodies,
    plain,
    wordEnd: (at) => silent(() => word(at, text.length)),
  };
}
