# The usage log

NanoBots, memory summaries and memory reviews run Claude Code with `--no-session-persistence`, and
a NanoBot on Codex runs in an `ephemeral` conversation, so the CLI keeps no transcript to count
tokens from. The node writes down what they used, in files of this computer for another local
program to read. They hold token counts, ids and the model's name, and are never sent to the cloud.

Only runs that keep no transcript are here, and that holds for any `source` to come: nothing is
counted both here and in the CLI's transcripts.

## Where

`<node home>/usage/headless-NNNNNN.jsonl`. The node home is `~/.devpit-node`
(`~/.devpit-node-dev` with `--env dev`), or `DEVPIT_NODE_HOME` when it is set. The folder is 0700 and a file is made 0600: the folder
is what keeps other accounts out of all of them. On Windows itself, the folder's access list does.
UTF-8, one JSON object per line.

- Lines are only added. A file is never renamed or rewritten, so an offset kept by file
  name stays good. If you empty the folder the numbers begin again, so have the reader
  forget its offsets too.
- A file that reached 4 MiB gets no more lines, and the one with the next number begins.
- The newest 16 files are kept, the one being written among them. The node does not know
  what was read: **a line is lost to a reader that stays away while 60 MiB or more are
  written after it**, some 170,000 lines of 350 bytes. No file goes by its age.
- They stay when the node is unpaired or paired with another account, and a line does not say which
  account it was. Delete the folder to be rid of them.

## A line

One for each model of each run, written when the run ends:

```json
{"v":1,"key":"5b0c7c1e-3f0a-4a52-9d0e-0a8f5d1c2b3a/claude-haiku-4-5","execution":"5b0c7c1e-3f0a-4a52-9d0e-0a8f5d1c2b3a","source":"nanobot","runId":"run_example","nanobotId":"bot_example","cli":"claude","model":"claude-haiku-4-5","at":"2030-01-02T03:04:05.000Z","tokens":{"input":1200,"output":340,"cacheRead":900,"cacheWrite":50,"cacheWrite5m":50,"cacheWrite1h":0}}
```

| Field | What |
|---|---|
| `v` | The format's version, `1`. Skip a line with one you do not know; new fields may come without a new version. |
| `key` | Unique to the line and never changed: count each key once. |
| `execution` | One run on this computer, made up by the node. The lines of a run's models share it. |
| `source` | `nanobot`, `memory_summary` or `memory_review`. More may come under the same `v`: see below. |
| `runId` | The cloud's id of the NanoBot's run, of the summary or of the review. The cloud may hand the same one out again, which is another `execution` with tokens of its own. |
| `nanobotId` | The NanoBot's id; only with `nanobot`. |
| `cli` | `claude` or `codex`. |
| `model` | As the CLI names it, or `null` when it is not known or does not look like a model's name. Only its form is looked at: a name you gave a deployment of your own is written as it is. A key kept on this computer is written as `***`. |
| `at` | When the run ended, in UTC. |
| `tokens` | See below. A kind that is not known is left out: that is not zero. |
| `partial` | `true` when the run may have used more than is written here; otherwise left out. |

`source`:

- `nanobot`: a NanoBot's run, also one that runs as its agent or as a mission.
- `memory_summary`: an agent's conversation summed up (`memory.summarize`).
- `memory_review`: finished work looked at for something to learn (`memory.review`).

```json
{"v":1,"key":"9d2f6a10-7b3c-4e8d-8f21-1c4b5a6d7e8f/claude-haiku-4-5","execution":"9d2f6a10-7b3c-4e8d-8f21-1c4b5a6d7e8f","source":"memory_review","runId":"review_example","cli":"claude","model":"claude-haiku-4-5","at":"2030-01-02T03:05:00.000Z","tokens":{"input":800,"output":60,"cacheRead":0,"cacheWrite":0},"partial":true}
```

Count a line whose `source` you do not know as any other, under that name or as "other": its
`key` and `tokens` mean the same. Do not skip it, or what it used is missing from the total.

`tokens`:

- `input`: read for the first time, without what went through the cache.
- `output`: written.
- `cacheRead`: read from the cache.
- `cacheWrite`: all that was put in the cache.
- `cacheWrite5m`, `cacheWrite1h`: how much of `cacheWrite` lasts five minutes and an hour.
  Do not add them to it. Only newer versions of Claude Code tell them by model; without them,
  or when their sum is less than `cacheWrite`, how long the rest lasts is not known. The node
  neither guesses nor splits it.

## Reading it

- Read every `headless-*.jsonl`, and add up by `key`, each once: lines may be written
  again after a disk error.
- Leave a last line with no line feed for later. Skip an empty line and one that is not
  JSON: a crash or a full disk may cut one short.

## What is not there

- Runs from before this log: nothing tells what they used.
- A run stopped before the CLI told anything has no line. One stopped later has what its
  messages told, with `partial`. From Claude Code that is the input and the cache: not the
  output since its last answer, nor the calls of its own helpers and searches. One that failed
  is `partial` too, as the call that failed may not be
  counted. When its total is below what its messages told, the messages stand and what only the
  total had is left out: the output, and the calls of helpers and searches.
- What a run used when the node itself is killed or the computer goes down, and lines
  the disk refused until the node stopped. Up to 1,000 lines wait in memory meanwhile. On Windows
  itself, updating the node, installing over it and uninstalling it kill it.
- Agents' turns and sessions, whose CLI keeps its own transcripts.
- Specialists. They keep no transcript either, but it is devflow that starts Claude Code and
  reads what it says. Its report of an attack that finished has counts, by the model asked for and
  not the one the CLI named, without the CLI's helpers; one that failed or was stopped has none.
