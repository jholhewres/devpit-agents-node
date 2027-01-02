# Changelog

## 0.9.0

- When an agent needs a key or a login from you, this computer's window asks you for it. You see who
  asked, what for and the address the key goes to, and you type it there. It goes only to that
  address, and devpit Agents is told only whether it worked.
- An agent may use the key of a service without seeing it. You choose how long it is good for, and
  whether it is for one task or all the agent's work. Every call to the service waits for your click.
  Keys kept are listed in Access, where you remove them.
- The node checks a key before it says it is done: the service refuses without it and takes it with it.
- Keys kept on this computer are hidden in what an agent's answers send to devpit Agents.
- On macOS, and on Linux without the app, the window opens from the list of programs.
- The tokens that NanoBots, memory summaries and memory reviews use are written to a file on this
  computer, for another program of yours to count. It holds numbers, ids and the model's name, never
  what was asked or answered, and is not sent to devpit Agents. See `docs/usage-log.md`.

Known issues:

- A key goes only to services on the web, over https. One of a service on your own network is still
  set up in the window's Advanced section.

## 0.8.9

- "Send now" works while an agent's long conversation is being shortened before it reads a report. That
  takes a few minutes, and your message waited behind it.
- Only your own message stops the shortening of a conversation whose agent rests. A report or an
  agent's question waits until it is over, where it used to start again from nothing each time.
  Your message to another agent stops one only when this computer has no place left for it.
- A busy processor no longer holds anything back. What agents start by themselves used to wait until
  the computer was less busy. Too little memory and a full disk still hold new work back.
- On a computer that serves a team, your own messages start before your team's, and the last place for
  messages, and for sessions, is yours alone. A team that filled every place, or the queue, kept you
  waiting or had your message refused.
- Your message with a document is no longer refused because of the smaller ones that agents or your
  team have waiting.

Known issues:

- "Send now" is not offered while your own message waits for a very long conversation to be shortened.
- A report whose turn fails while its conversation is shortened is not told again with the next turn.

## 0.8.8

- In a new installation your agents may use the MCP servers of your Claude Code from the start. An
  installation from before stays as it is, and the window asks you once.
- The same switch lets your agents read the skills of your Claude Code. The node does not
  send the text of a skill to devpit Agents, but an agent may quote what it read in an answer. The
  window says what is sent. If you had the switch on already, agents read them only once you say so,
  and you may keep the servers alone.
- Access shows which skills your agents do not read, and why.
- What deletes with one of those servers asks you first, also with full access. The node goes by the
  tool's name, what its server says of it and what it is given.
- Longer texts are shortened the right way, and a summary that cannot be sent is reported.

Known issues:

- A tool that deletes without saying so in any of these is not recognised.
- A session that was open before the update goes on as it was until it is opened again.
- Agents on Codex or OpenCode do not have your servers or skills yet.

## 0.8.6

- The web no longer shows the detail of tools that are not the node's own, such as those of your
  CLI's MCP servers: only the tool's name and whether it failed. A permission prompt still shows what
  you are asked to approve.

## 0.8.5

- An answer to a permission prompt that comes as soon as the prompt shows is taken. Claude Code
  ignores Enter in a prompt's first moments, so the node waits half a second before it presses it.

Known issues:

- It was not measured whether an MCP server's form and the choice of colours ignore an early Enter
  too. If one does, it stays open and waits for you.

## 0.8.4

- An agent may hand on, learn or open a project whose folder is inside the folders you gave it, even
  when the project is not named in its access. When it may not, the refusal says which folder is
  missing.
- **Accounts and engines** shows whose each Claude account is: its e-mail, organization and folder.
  They stay on this computer. Before it saves an account it says what will change, and tells when a
  folder is already another account's.
- The first screens of a new Claude account no longer hold a session in silence. The node chooses
  the theme, the security notes are read once in **Accounts and engines**, and a screen it does not
  know is shown as waiting for you, with its text.
- A session whose screen stands still while it should be working says so.
- The folder of a session is looked at again right before it opens.

Known issues:

- A permission prompt sometimes comes again when its answer came just as the prompt showed. Answer it
  once more.
- A message that Claude Code loses while it sits at its prompt is not told of: the session shows as
  idle.

## 0.8.3

- A session of an agent that asks before it writes no longer asks for what only reads in Anchored and
  in the devpit plugin of your Claude Code, nor for the tools you already let run unasked. What
  writes, or is not known, still asks. Sessions that are open gain it once the node restarts.
- A question about an MCP tool says which tool it is and what it does.

## 0.8.2

- `devflow_status` on a folder that does not exist yet says so, and what to do next. Before, it
  answered that devflow itself was missing.
- Agents no longer hand you devflow's commands to run in a terminal: a session in the project sets
  devflow up, and what it asks comes to you as buttons.
- The login of each Claude account shows on the web as soon as the node starts. Before, it could
  take up to five minutes.

## 0.8.1

- Testing an account opened by a command, or any other, understands the answer of a Claude Code
  with `verbose` on. Before, the test failed with "It did not answer" though the account worked.
  When Claude Code says nothing, or something else, the page now says what to do.
- **Accounts and engines** says whether you are logged in to Codex and OpenCode on this computer,
  as each program tells, and why agents still need a key there. The login itself is never read.
- Adding a folder known to keep keys or logins asks first, on the page, and warns in the terminal.
  Such a folder opens only if you add it on this computer, and we recommend that you do not; the
  texts that said it never opens are corrected.
- On Windows, the installer's last page could fail with "CreateProcess failed; code 2". It happened
  when the folder that leads to the version in use was missing at that moment. The installer no
  longer depends on it there: it opens the version it just installed. A test clicks through the
  installer, new and over an older version, and checks that Windows finds and starts both options.
- While connecting a computer, the page and `devpit-node pair --open` ask you to type the code in
  devpit Agents, as it now expects.
- When the processor is busy, the page explains that what you ask for runs as usual, that what
  agents start by themselves waits, and that it passes by itself.

## 0.8.0

- Every session is now a whole Claude Code, at the level this computer allows. Sessions that only
  read, and the level `read-only`, are gone. If you had chosen that level, sessions ask before
  each action until you choose another.
- The first time a session opens in a folder you have not listed, Claude Code asks whether you
  trust it, in the session's terminal, as it does when you open it yourself. On your yes it loads
  the project's settings, hooks and MCP servers. A project still cannot change the account or the
  address used.
- A worktree of a repository you trust is trusted too.
- Once Claude Code is installed, everything is set up on the page, with no terminal. **Accounts
  and engines** adds a Claude account and opens its login, takes another provider's address, key
  and models, and tests it; it says what Codex and OpenCode lack, takes their keys and updates
  them. A key stays on the computer and is never shown again.
- For Ubuntu and Debian on x64 there is an app, `devpit-agents-linux-x64.deb`, with a window and
  a tray icon. It installs the node, pairs the computer and holds all its settings. Closing the
  window leaves it in the tray, where the desktop has one. Quit ends the node when the app runs
  it, and asks when it runs as a service. On Windows and Mac there is no app
  yet: the same settings are on the page that `devpit-node screen` opens.
- A new version shows on the page, with what changes, once it is let out to your computer. You
  can update at once, with automatic updates off or while an agent works: open sessions go on, and
  a version that does not come up well is undone, where a service or the app runs the node. The
  app also shows it in the tray's menu, and a notice of the system says it once.
- An account can be a command you already use to open Claude Code: a function or an alias of your
  terminal, a script or a program. It works wherever an account does, several may be of the same
  provider, and your command stays as it is. It must call `claude` by its name and pass on what
  it is given: the page tests that and says what to change. If it skips permissions, the level
  in Access counts instead. On Linux and Mac, for Claude Code. On a Mac it was tested only with
  a stand-in for Claude Code.
- **Access** has two choices: any folder of the computer or only those you list, and the most
  your agents may do, up to full access. Nothing opens by itself with this version: what you had
  stays until you choose. In a terminal, `devpit-node folders free` and
  `devpit-node config set permissions.level LEVEL`.
- **This app** looks for a new version, checks the computer and says how to put right what is
  wrong. Secrets and the programs of MCP servers can be added there too.
- With any folder open, those of programs that start by themselves (`~/.config/autostart`,
  `~/.local/bin`, systemd's) and of more logins stay closed.
- Another default account applies as soon as nothing is running, with no restart by hand.
- The page starts the node when it is stopped, and says in its own words what is wrong.
- On Linux and Mac, at the levels that ask, an action is refused when the node's check of it
  cannot run, as it already was on Windows, and the session says why and what to do. Until now
  Claude Code went on by its own rules. The check has 60 seconds, where it had 10, so that a busy
  computer does not refuse a call for being slow. With a Claude Code older than 2.1.295 on Linux
  or Mac, a check past those 60 seconds still lets the action go: **Accounts and engines** says
  so, with the button to update.
- Run inside a session, `devpit-node` refuses to open more folders, raise the level or change
  accounts. At full access a session does what you can do, and this does not hold it.
- Before OpenCode goes from its version 1 to 2, the page says what that changes.
- The page opens in Portuguese on a computer in Portuguese, and in English on any other.
- A session's terminal no longer shows lines twice when its size changes in the middle of an
  answer: with a new width the node draws the last 1000 lines again together with the screen, or
  as many as the page had asked for. "Older lines" brings the rest. A new height alone sends the
  screen, and the past stays as it was, unless a taller pane took lines back from it.
- Text of more than about 5 KB pasted into a session's terminal is typed whole, or of more than
  about 1 KB with tmux 3.8. Until now all of it was refused.

## 0.7.0

- A session paused or stopped in the middle of a reply keeps what it had written so far, and
  goes on from there when it is opened again. Until now that text was lost.
- A message can take documents with its text: PDF, and text files such as Markdown, CSV, JSON
  and logs. The agent reads them as data, never as orders. A PDF works on Claude Code, and on
  OpenCode with a model that takes PDFs; not on Codex. Only your own message takes one, not
  work an agent hands on. This needs a version of devpit Agents that sends them.
- In the turn that brings a document, a write by a connector always asks you first, whatever the
  agent's level. In the later messages of that conversation the agent's level counts again, as
  after a mail or a page it read, and the document is still part of the conversation.
- The chat can open a file that an agent's session read or wrote on your computer: text,
  Markdown, CSV, JSON, logs and pictures. Only one its Claude Code opened itself with its file
  tools counts, never one that a text names or a shell command read. It must still be in that
  agent's folders, a file that by its name may hold a secret does not open, and what looks like
  one in a text is hidden. After the node starts again, a file opens once a session has read or
  written it anew. On Linux and macOS, not yet on Windows. This needs a version of devpit Agents
  that offers it.
- What looks like a secret is told by its Portuguese name too, as in `Senha: x` or
  `Chave de API: x`, in every place where the node already hid one by its English name; and so
  is a file, as `senhas.txt`. An agent's reply and a session's terminal are still sent as they are.
- The log no longer keeps what a provider or a CLI wrote in an error once an agent's
  conversation may hold a document, a mail or a page. A NanoBot's run on Codex still logs it.

## 0.6.1

- A permission prompt that counts down to its own refusal keeps its id, and takes the operator's
  click while it counts.
- When a permission prompt told with its command is answered at the terminal, a click on it is no
  longer taken for the next one, which shows the same command for another folder.
- Two edits of files with one name, in folders called like `5m` and `15m`, are two prompts.

## 0.6.0

- A NanoBot's mission can use a tool of your own Claude Code's MCP servers whose name does not
  say whether it changes anything, such as `board_list`, once you approve that exact name on
  the web. This computer must allow those servers, as before, and checks each run's approval
  itself. A tool named as one that writes stays refused, approved or not. This needs a version
  of devpit Agents that asks for the approval.
- The end of a mission's run says which tools it called and how often, never with what.
- A mission no longer uses a tool named as one that opens addresses or searches the web, such
  as `fetch_uri`. One whose name reads and goes on with what may be a
  write, such as `search_reindex`, needs your approval, and `list_open_issues` can now have
  it. One joined to a second action stays refused, such as
  `get_and_delete`, and now in Portuguese too, such as `get_e_apagar`.
- A NanoBot's run that is tried again really runs again, never beside the try before it, and
  its end says which try it was. This needs a version of devpit Agents that tells them apart.
- More names are taken for the open web, which no mission may reach: `fetchURLHTML`,
  `search_google`, `search_online`, a tool named just `fetch`, and any tool of a server named
  as the web. `searchReIndex` needs your approval, as `search_reindex` does.
- A mission that may write, with a tool you approved or with its agent's own MCP server, does
  not run the same try twice, also after this computer or its node started again.
- This computer's page no longer shows a stray "null" under its name.
- A mission's approved tools were tried with the real Claude Code, in a signed-in profile and
  with a list of servers made for the test. Not tried: the usual `~/.claude` folder, and a
  list that a person's own Claude Code gives.

## 0.5.0

- In testing: agents, the Assistant and NanoBots can run on Codex, with your own OpenAI API key.
  It needs Codex 0.177 or newer on this computer, and the key kept here:
  `devpit-node secrets set CODEX_API_KEY`. A ChatGPT login is not used. What
  OpenAI charges for it goes to that key. Codex gets the same devpit tools and
  nothing else of your computer; it does not search the web, and sessions in the
  terminal stay on Claude Code.
- In testing: agents' turns can run on OpenCode, with a model and a key of yours for its provider:
  `devpit-node secrets set OPENCODE_OPENROUTER_KEY`, for example. It needs OpenCode 2.6 and
  Linux 6.12 or newer, as it only runs closed in by the system: it sees nothing of your computer.
- When an agent changes to another CLI, its new conversation starts with the
  latest of the one before, and can search the rest.

## 0.4.0

- A read-only session asks for no permission any more. What it may not do is refused with the
  reason, and its agent reads how many calls were. It opens the other folders that you listed on
  this computer or named in the agent's scope, and no others. Of the services connected to its
  agent it only reads too.
- On a computer that cannot close commands in (macOS, Windows, an old Linux), a read-only session
  now runs none, and reads with its own tools.
- A session says where its work stands: step, what comes next and what holds it. Agents may leave
  a follow-up for later on a task of theirs, and say how long they wait for another's answer.
  These need a cloud that takes them.
- A message a session holds can be delivered at once, which cuts what it is doing.
- A session kept open may say until when, a day at most.
- An agent may learn from finished work with a small model on this computer, when you turn it on.

## 0.3.33

- An agent that works in a project may also open a session in a git worktree beside it, so two
  pieces of work go on at once. Only where this computer's allowed folders open that worktree,
  and only when git itself says it belongs to the project's repository.
- A NanoBot may read with a tool that has `__` in its own name, as those of a server that stands
  before others do, and a refused name says which rule it broke.
- A permission prompt keeps its id while a clock on the screen beside its call runs, so that the
  operator's click still finds it. A prompt that is drawn anew by itself is told in the log.

## 0.3.32

- When you ask an agent for something, it can read with the MCP servers of its own Claude Code
  profile, such as an issue tracker or a team chat, without your letting each tool run first.
  This computer still has to allow them (`devpit-node mcp cli-servers allow`).
- What creates, sends, changes or deletes with one of them waits for your click in the chat, good
  for that one call. An agent at full access may do it by itself, if you leave its connectors
  free to write.
- One server that is misconfigured, slow or has no login no longer takes the others with it. The
  agent is told which are out and why.
- An agent's answer no longer waits while Claude Code lists all its servers.
- devpit Agents shows up to 256 of your servers instead of 64, and how each one is.

## 0.3.31

- A session's terminal on the web opens at the size it is shown at, follows a change of
  size without waiting behind what is typed, and is drawn again after it.
- Opened again, the terminal takes pastes and arrow keys as its program asked, and can show
  up to 5,000 lines of its past.
- Sessions start with a terminal of 256 colours and more, instead of 8.
- The node's page turns typing from the web on with one press.
- Where you have devflow installed, the Assistant and your technical agents can read what it
  says of a project, with its own commands, before they tell you what to do with it.
- The log says how many bytes typed from the web were refused, never which.
- When a tool in a session asks you to confirm something, such as devflow before it is
  switched on, you can answer from the web. Only you can: no agent answers for you.
- A message sent to a session waits while such a form is open, instead of answering it.
- A session that ended its turn while work of its own still runs in the background says so to
  devpit Agents, which no longer takes it for a session with nothing left to do.
- The Assistant can read in your other MCP servers, such as a task board, with the lookups you let
  run unasked. One it was refused shows on this computer's page, for you to allow.
- What you or its agent writes to a session at work reaches it before its next tool call, which
  does not run, and no longer waits for the turn to end.
- A session's `brief` tool also gives what you or its agent wrote to it later, with the date,
  so a session that lost its thread goes by the latest word and not by the first one.
- How long each part of a turn took, and how much context it read, is told to the web app:
  the wait for this computer, the compaction, the CLI's start and its first words.
- A long conversation is compacted while its agent rests, from 80,000 tokens, or 60,000 for
  the Assistant, so your next message does not wait for it. A turn that comes in stops the compaction.
- After an update, a conversation is compacted before a turn only when a tool changed in a
  way that would make its calls wrong. A smaller change waits until the agent rests.
- The Assistant loads your CLI's own MCP servers only to answer your messages, not for the
  reports and results it reads on its own.
- The log says how busy the computer is, and how much it takes, when a turn waits to start.

## 0.3.30

- A NanoBot with a mission can read with exact tools of the MCP servers you added to your
  own Claude Code, such as an issue tracker, when its agent loads them and this computer
  allows it (`devpit-node mcp cli-servers allow`). Only remote servers and only tools named
  as reads: it gets no other server, no setting and no tool that writes.
- The Assistant can set the Claude profile a NanoBot runs with, when you ask for it.
- On Linux and Windows, `devpit-node update` and the installer find a new version as soon as
  its programs are out, without waiting for the Mac's. A Mac is told of it once it has its own.
- 0.3.29 was never released: what it had is here.

## 0.3.28

- What an agent's settings say reaches the Assistant as data, not as instructions, also in
  the answer to making or changing an agent.

## 0.3.27

- A turn of any agent begins with only the few devpit tools it nearly always needs. Every
  other tool, devpit's and other MCP servers', is loaded when the turn looks for it,
  instead of being sent to the model at each call.
- A long conversation is compacted before it slows its agent down: from 150,000 tokens
  before a report, and from 250,000 before your own message.
- The Assistant can make up to 50 projects in one call.
- The Assistant can read an agent's settings and change what it may do, must not do and
  its rules, put its model, effort, picture and limits back to the default, and give it
  up to 50 projects. It can also list archived agents and bring one back as it was.
- The Assistant can stop an agent from loading your CLI's own MCP servers, or switch some
  servers off for it. Only you switch one on again, in the web.
- Asked to have an agent load your CLI's own MCP servers, the Assistant proposes it and
  you confirm on a card in the chat. The computer must allow it too, as before, with
  `devpit-node mcp cli-servers allow`.
- devpit Agents can suggest projects from the folders you already use in Claude Code and
  Codex, once it takes them. Of each session the node reads only its folder and its date.
- The web gets the folders your agents may open, and only how many others there are.
  `devpit-node folders suggest` lists them all on this computer, and
  `devpit-node folders suggest allow` lets the web show the others too. It is off by
  default, only this computer turns it on, and it opens no folder.
- A computer with a Linux before 6.12, as Ubuntu 22.04, can be given to a team: the node's
  own check no longer counts as a program that stands in the way.
- `devpit-node team enable` names the programs that keep a team from using a computer with
  a Linux before 6.12, instead of calling every such computer a desktop.

## 0.3.26

- Node starts in a session that only reads: it may read OpenSSL's settings, which hold
  no key.
- An agent that gave a session its work ends its turn and is woken by the report,
  instead of reading the session's screen over and over.
- An agent opens a read-only session only for work that is all reading, not for an
  attack, tests or a build.
- A turn whose CLI never reached its API, and called no tool, runs again once when the
  network is back.

## 0.3.25

- A message to an agent can carry pictures.
- An agent can save a memory to one of its projects or to their company, once devpit
  Agents takes it.
- A turn that was put aside and started again is no longer ended by the end of the
  start before it.

## 0.3.24

- A permission prompt taller than the session's screen can be answered from the web
  again. Each time the live terminal changed the screen's size, the prompt was told
  as a new one, and an answer to it came too late. This hit a prompt opened before the
  node was updated, most of all.

## 0.3.23

- An agent on a Claude Code profile kept in the CLI's default folder now has the MCP
  servers of that login, as the CLI has them on its own.
- The Assistant can make an agent or a project on another computer of the account, and
  choose an agent's Claude Code profile, once devpit Agents takes it. Until then the
  node does not offer it.
- An agent whose folders include a link, or a path through one, is refused on the
  computer it works on, with the reason. Name the folder by its real path in its scope.

## 0.3.22

- A session an agent keeps open for a follow-up now closes after 4 hours idle, or after
  its own idle limit when that is longer. A session that runs a turn or waits on a
  permission prompt is never idle. A closed session can be opened again with its
  conversation.

## 0.3.21

A simpler pairing, and a daily cleanup of what the node leaves on the computer.

- `devpit-node pair --open` opens the approval page in your browser with the code
  filled in, and ends once the computer is paired. Over ssh, or with no browser, it
  shows the code and the link. On Windows it opens the local page, as before.
- While Claude Code, its login or tmux is missing, the node looks for it every 10
  seconds for its first half hour, and then once a minute. You do not restart it.
- A session's temporary folder goes when the session ends, read-only files in it
  included. Once a day the node clears those that a crash left.
- What the computer keeps of an agent that devpit Agents deleted for good goes too: the
  agent's folder and its own conversations. Archived agents keep everything. Your
  projects, and the Claude Code conversations you opened, are never touched.
- `devpit-node status` and the local page say how much disk the node takes.
- Installing on a server gives a slow disk more time to create the node's account, and
  says so when a step takes too long.

## 0.3.20

Fewer permission prompts, with no more access for sessions.

- A task that only reads can open as a read-only session. Its commands run without a
  question because the system closes them in: they write nothing but temporary files
  and reach no network or other program. It needs Linux 6.12 or later, or WSL 2 with such
  a kernel. Elsewhere, macOS and Windows included, the session edits nothing and asks about
  each command.
- A read-only session can read the repository's history, a secret once committed there
  included.
- A read-only session that needs other folders asks for them together, once. Your yes
  holds for that session alone, and files whose names say that they hold a secret stay
  closed.
- On the local page you choose which tools of your MCP servers sessions may use without
  asking. The list starts empty, and a tool whose name says that it changes something
  always asks.
- A prompt says what will run also when a session asks for several things at once. When
  the computer cannot tell, it sends what the terminal shows, and why.
- Each session has its own temporary folder, which it reads without asking.

## 0.3.19

This version has security fixes: update every computer.

## 0.3.18

This version has security fixes: update every computer.

- The node runs on a Mac, Apple silicon or Intel, with the same install command. It
  is a service of your account: it starts when you log in, and open sessions go on
  when it restarts.
- You choose whether the node starts with the computer: on its local page, with
  `devpit-node config set autostart off`, or with
  `devpit-node service install --no-autostart`. `devpit-node service start`, `stop`
  and `restart` are new.
- A message that went into a session while somebody typed there is not sent over
  their text. devpit Agents holds it again, and it goes in later unless they sent it.
  Text you left in a session's input is yours: a message waits until you send or
  clear it.
  Two limits: one whose words you changed before you sent it goes in again, and a
  key in the few milliseconds before the node's Enter is not seen.
- The log says why there was no room for a session or a turn, with the figures.
- `devpit-node update` leaves alone a service that runs something else through a
  systemd drop-in.
- A turn goes on when the connection to devpit Agents drops, for up to 10 minutes,
  and its answer arrives once the computer is back.
- A long message the CLI folds into one line goes in also when its Enter was lost
  while the CLI still drew its screen.
  Two limits: a long first task may wait at the prompt, unsent, when Claude Code is very
  slow to open; and one you send yourself in the very moment its session ends may be
  told as not sent.
- Work that Claude Code refuses for want of a login says which it is: you are not
  logged in, or this version of Claude Code did not use the login you have.
- The node runs on Windows by itself, without WSL: download `devpit-agents-setup.exe`
  and open it. It offers Git for Windows and Claude Code where they are missing, needs
  no administrator, and starts the node when you log on. An install inside WSL 2 goes
  on as it is.
  - Sessions run in the Bash of Git for Windows and have no PowerShell tool. Your common
    folders open by themselves; `AppData` and the folders Windows hides stay closed.
  - Not there yet: nothing isolates the commands agents run, which can do what your
    account can; starting at logon cannot be turned off; and the installer has no
    Windows certificate, so SmartScreen warns about it.

## 0.3.17

0.3.16 was never published: what it was to bring is here.

- With `setting-sources user`, a project's `.mcp.json` is left out too. Until now Claude
  Code still offered its MCP servers. Where the folder or one above it has that file, a
  session does without your own MCP servers as well, and says so. The same holds when the
  node leaves the folder's settings out because your address holds a password or a token.
- Folders open by themselves. After pairing, a session opens in any common folder of
  your home, with nothing to add. Your home folder itself, hidden folders, `Library`
  on a Mac, `AppData` on Windows, `snap` on Linux, the node's own folder, your Claude Code
  profiles and what is outside your home stay closed. At the default level a session edits
  its own folder without asking; outside it, it still asks you (`auto` and `full` do not).
  - A computer that has a list, an empty one too, keeps it: nothing you took off comes
    back. To change: `devpit-node folders auto`, or `folders only` for just those you
    list, or one click on the local page. One that never had a list becomes automatic.
  - A project's own settings, hooks and MCP servers load only in a folder you listed, or
    trust in Claude Code or with `devpit-node config set trusted-folders.add`. Elsewhere
    the session opens without them and says so. Claude Code, opened there by you later,
    no longer asks whether you trust the folder.
- Releases are signed. The installer and `devpit-node update` refuse one that is
  not signed by the project or that changed since. A folder with a build of your
  own needs `--unsigned`.
- The node updates itself on your own computer, while no agent works. Open
  sessions go on. If the new version does not connect, it goes back to the one it
  had and devpit Agents says so. Versions go out to a part of the computers at a
  time. To turn it off: `devpit-node config set auto-update deny`, or on the local
  page. A server's node is not updated by itself: devpit Agents shows when a
  version is out.
- A computer you revoke on the web stops working: its turns, NanoBots and
  sessions end, and it takes no more until it is paired again. Conversations and
  files stay on it. One that is offline learns of it when it connects again; to
  stop it at once, run `devpit-node unpair` on it.
- A session in a folder inside a git repository starts with Claude Code 2.1.353,
  which asks there whether you trust the repository.
- A session starts work only once Claude Code runs the node's permission checks;
  if it does not, the session closes and says why.

Known limit: a long message may rarely stay in a session's input, unsent. The session
then asks you to look; press Enter in its terminal. The next version fixes it.

## 0.3.15

Update as soon as you can, above all if you open projects other people write to:
until 0.3.14, a project's own settings could make a session send its requests,
with your login, to an address the project chose.

- A project's own Claude Code settings no longer change the account, the
  address, the provider or the proxy a session uses. The session says which
  names of which file were ignored. What you, or your company, set outside the
  project goes on. If you want a project's own, accept it on this computer with
  `devpit-node config set project-accounts.add FOLDER`, or in the local page
  under Advanced; when those settings change, accept them again. It has no
  effect on a login chosen by name.
  - A project that sets a token or a key you set too opens no session until you
    remove it there or accept it.
  - One limit: a token or a key you set yourself is not copied by the node. If a
    project writes its own while a session is open, that session may use it, at
    your address, and says so at the next message.
- If you let the Assistant approve what you say yes to in the chat
  (`assistant-answers chat`), it can now do so in any session, yours and other
  agents' too. In a session it did not start, it answers only what you told it
  to in the chat after the prompt showed. What it may approve is the same:
  pushes, pull requests, deploys, production, deletions, root and secrets are
  always asked of you.
- A long message no longer stays in a session's input when the computer is busy.
- An answer to a permission prompt counts once the prompt closes. One that was
  lost comes back with its command, instead of reading as answered.
- What an agent keeps in memory after a NanoBot brought it something is never
  marked as free of outside text, also in later messages of the conversation.
- A git repository that borrows objects from another is asked about also on
  disks that ignore case, as a project under `/mnt/c` in WSL2 or on a Mac.
- In WSL2, a secret on a Windows disk is asked about by whatever name the file is
  opened.

## 0.3.14

- Agents can use other Claude Code logins of this computer, such as a work
  account. Log in to each in a folder of its own and name it with
  `devpit-node config set claude-profiles.add work=$HOME/.claude-work`, or in
  the local page. devpit Agents is told the names and whether each is logged in,
  never the folder or the account. Work that asks for a login this computer does
  not have is refused, never run on another account, also when a usage limit is
  reached. It needs devpit Agents to support it.
- The local page has the look of devpit Agents, dark or light, in English or
  Portuguese. It shows the computer's state first, with the settings and what
  stays where on pages of their own.
- Folders and addresses can be typed in the local page's lists. Before, only
  pasting with the mouse worked.
- A pairing that cannot reach devpit Agents says so, instead of reading as refused.
- Messages of the protocol that no node ever used were removed.
- Known issue: on a very busy computer, a long message may stay in a session's
  input without being sent. Press Enter in its terminal to send it.

## 0.3.13

- A session no longer stops to ask about a line of several plain reads, such as
  `cd app && git log | head`. Each command in it must be one that would not ask
  alone; a line with anything else asks, as before.
- You can let the Assistant approve what you say yes to in the chat: a file read
  outside the folder, an edit, a test, a commit and other plain commands. It is
  off until you run `devpit-node permissions assistant-answers chat` on this
  computer, and works once devpit Agents supports it. Pushes, pull requests,
  deploys, production, deletions and root are always asked of you. What `allow`
  was before is now called `reads`, and stays as you set it.
- The node tells devpit Agents when a session's conversation was summarized to
  make room, so it can tell the session again what it needs.

## 0.3.12

- A message sent to a session is confirmed only once it is saved on this
  computer, and is typed once. If the node stops while typing it, the next one
  finishes it, unless you typed there in the meantime.
- A permission request shows more of what will run: long commands, commands a
  narrow terminal broke in two and more edits to code files. When something is
  left out, the request says why. An edit that replaces every match says so.
- Messages wait behind every menu of Claude Code, such as a question or a plan
  to approve, instead of being typed into it.
- A session says when Claude Code itself stopped it, over a usage limit or an
  error of its API.
- An agent can ask that a session stay open after its work is done, for a
  follow-up. Your stop and the limit on sessions still close it. It works once
  devpit Agents supports it; until then sessions close as before.
- After an update, agents and sessions with an older conversation get the node's
  current tools. For that the conversation is summarized once, and goes on.
- A turn that cannot be saved to disk is not run, so it never runs twice, and
  `devpit-node status` says what is wrong even with a full disk.
- Security: reading a Git repository is allowed without asking only when it runs
  no program of the repository's and reads nothing outside it; otherwise you are
  asked. Reads with `git -C` in a folder the agent may use no longer ask.
- Security: a tool of a connected service that can open any address asks first.
  A secret the node knows is hidden in every part of a request, and the start of
  a second node and agents tied to a replaced folder are checked more strictly.
- The log says which calls the node asked about or refused, never their content.
- Removed five messages between the node and devpit Agents that nothing used.
  What the node itself uses is in `devpit-node status`, as before.

## 0.3.11

- A session in a new folder no longer stops at Claude Code's "Trust this
  folder?" question: the node answers it for a folder you allowed, as it did
  with the earlier wording. Every other startup menu is still yours to answer.
- A task typed into a session as Claude Code was still starting could stay in its
  input, not sent. The node now waits for the input, and presses Enter once more
  only while the input holds exactly what it typed.
- A live terminal opened on a menu redraws it in place.

## 0.3.10

- NanoBot missions combine a single objective with a specialist's procedure,
  explicit restrictions, scoped context, selected project documents and exact
  MCP tool names. They do not inherit a terminal, personal CLI settings or chat.
- The Assistant can check mission support for the intended host and prepare
  training through the NanoBot tools. Existing runs keep their previous mode.

## 0.3.9

- Direct status rechecks such as “vê agora” use read-only devpit and connection
  tools. Headless turns load the available tool schemas without ToolSearch.
- Clarify how the Assistant handles changes of scope, reports and NanoBot
  budgets. Fixed operations still require a local catalog and operator review.
- Discard late results after cancellation and check CLI exit status before
  reporting success.

## 0.3.8

- NanoBots stay isolated by default. Configure their model, limits, web search
  and access to the host agent's MCP servers on the web or through the Assistant.
- With a Full access ceiling, a node can run one operator-approved local
  executable per run, without a model, remote arguments or automatic retries.
  Only install programs you trust: they run with the node user's permissions.
  Place them in `~/.devpit-node/nanobot-operations/<action>/<target>` with
  private directories and files (0700 or 0500). Changing the executable
  requires a new review.

## 0.3.7

- The node installs with one command:
  `curl -fsSL https://github.com/jholhewres/devpit-agents-node/releases/latest/download/install.sh | sh`
  (`| sudo sh` on a server). A release now has `install.sh`, the same file as
  `node.sh`, which is still there. A download of it that is cut short runs
  nothing.
- Installing and updating no longer use the GitHub CLI: the project's releases
  are public, and need no login.

## 0.3.6

- The node no longer runs Anchored or keeps any memory of its own: devpit Agents
  keeps what your agents remember, as it has since 0.3.4. One process fewer on
  your computer (Anchored took about 0.4 s to start and up to 900 MB while it
  searched), and nothing more to install for memory. With a devpit Agents from
  before 0.3.4, the `memory_*` tools say they need an update, and nothing is
  saved or looked up. The memory an older node kept stays on disk, untouched, in
  `~/.devpit-node/memory`; `devpit-node doctor` no longer has a memory check,
  and the `anchored` setting in `config.json` is ignored.
- A turn the node stops because its CLI started with its own tools, with an MCP
  server the agent does without, or without the devpit Agents MCP now says so
  with a code of its own, so the web says why in your language.

## 0.3.5

- A NanoBot can run as the agent it belongs to: with that agent's prompt and MCP
  servers and only the connected services you chose for it, in a conversation of
  its own that nothing keeps and that leaves the agent free for its own work. It
  reads from those services and never writes, has none of the devpit tools
  (memory, messages, tasks) and is given the web only when it holds nothing
  private.
- Such a run may say the job cannot be done, and why. Stopped, or at its limit
  of time or tokens, it hands over the end of what it had written.
- A NanoBot's search no longer slips past its tokens when the search's question
  reaches the node before the line that says what was spent.

## 0.3.4

- With a cloud that keeps the agents' memory, the node keeps none of its own:
  the `memory_*` tools go to the cloud, which also keeps a session's finished
  report in its project's memory. A turn and a session start with what the cloud
  remembers for them: your standing words with their instructions, the rest
  with their input as data, never what the same conversation was already told.
  With an older cloud the node keeps the memory itself, as before.
- The node says whether the conversation that saves a memory read the web,
  mail, another server or a NanoBot's result, from what its CLI called: such a
  memory is no one's word but a page's. A save that may hold a key, a token or a
  password is refused.
- Offline, a save waits on the node (100 at most, for a day) and is sent once
  the cloud is back; every other memory call says the cloud cannot be reached.
- When Claude Code compacts an agent's conversation, the cloud is told, and the
  next turn is told again what it remembers.
- The cloud can have an agent's chat summed up on this computer, by a small
  model with no tool and nothing of yours but what was said.

## 0.3.3

- A NanoBot can search the web and open pages, and read from your connected
  services, when its run asks for it; without that it has no tool, as before. A
  run that uses the web is given none of your items, answers or services. The
  node opens the pages: only those a search or a page led to, or on a site your
  instruction names, and never one on this computer or a private network.
- A run with tools stops calling at its limit of calls, time or tokens, and
  hands over what it has.
- What a NanoBot writes comes out as plain text, with no link, image or HTML in
  it. An address is only in a field named `link`, as the run was given it.
- A session you switch to another mode, with "Yes, and switch to auto mode" or
  in its terminal, is asked about at that mode from then on, never past this
  computer's ceiling, and the web shows its new level. Before, the node went on
  asking at the level it started at. A subagent's own mode counts for nothing.
- A session whose turn you stopped before Claude Code began its answer is idle
  again, and the next message goes in alone, not added to the one that was put
  back in its input. One that sits at its prompt with nothing running is idle
  too, though Claude Code did not say so.
- The web is told who stopped a session's last turn, as far as the node can
  tell: you from the web, you at the computer, or nobody it knows of. After each
  reconnection it is told again how every open session stands.
- `devpit-node status` counts the sessions in each state as they are now.
- A tap or a key from the web's live terminal is not typed while a permission
  prompt is being answered or has just opened, where it could choose in a prompt
  nobody read. The web says so, to look and try again. Esc and Ctrl-C always go
  through.
- A No to a prompt is told as what stopped the turn, with who gave it: you, or an
  agent.
- `devpit-node diagnose on [MINUTES]` makes the log closer for a while (30
  minutes when not given) without starting the service again, and it goes back
  by itself. It never logs what was typed, shown or run.

## 0.3.2

- At `ask` and `default` a session no longer asks before it reads in another
  folder you allowed on this computer, as long as the folder is inside its
  agent's scope. That goes for Claude Code's own reads and for a read command by
  itself (`cat`, `ls`, `grep`...); a line of several commands, and git in another
  folder, still ask. A folder you take off the list, or one outside the scope, asks
  as before, and so does every change to a file.
- A file whose name says it holds a secret (`.env`, a key, credentials) asks at
  every level below `auto`, now in the session's own folder too. The Assistant
  cannot answer that one for you.
- A session whose turn you stopped, with Esc or with a "No" to a prompt, is idle
  again within seconds. It stayed busy for good: the messages that waited never
  went in, and it was never closed for being idle. One already stuck corrects
  itself once this version runs, and keeps its conversation.
- The Assistant can put an agent in a group, by the group's name, and take it out.

## 0.3.1

Security fixes, from an attack on the node.

- Pairing again with `--force` revokes the token it replaces, and says when it
  could not.
- A credentials or secrets file that other accounts could read is closed to them
  when the node reads it, and the log says so.
- An approval kept on disk is checked against its signature again when the node
  starts; the approval keys are changed by one program at a time.
- A connection's tool that reads and also does something else, by its name
  (`FIND_OR_BOOK_ROOM`), asks for your approval.
- Pairing with another account, or again, starts the web's settings over: the
  earlier one's limits no longer stay.
- `update --from` takes no password in its address, and the update log is
  readable by you alone. A release refused before its download is recorded too.
- On a Mac, `screen --open` no longer shows the page's one-use link in the list
  of running programs, where another account could take it.
- A permission prompt never hides a part of what it asks about. An edit or a
  tool's arguments that may hold a secret are not shown in the web at all, as a
  command already was: the prompt says to read them in the session. Before, what
  runs could show as `[hidden]`, as if it were a password.
- A permission prompt shows every character that cannot be seen, and odd spaces,
  as its code. An edit is drawn by what its tool does, and not at all when it
  also says something else. A line break that only one of the two texts ends with
  is shown as a change.
- More passwords are hidden before they leave the computer: those with a shell's
  sign in a settings file or escaped in a command, those of more programs
  (`redis-cli`, `podman`, `mariadb`, `mongosh`, `sqlcmd`, `zip`...), and a
  secret of yours that has several lines, or a part of it.
- A long line in a prompt or on a session's screen no longer holds the node.
- One agent can no longer fill the queue of the node's own tools.
- Control characters in a log line are written as their code.
- The Claude Code profile is refused when anything directly in it can be changed
  by another account, and so is one with a shell snapshot another account can.
- A message to an agent never runs twice: one the cloud sends again after a lost
  connection, or after the node started again, is refused with the code
  `already_ran` and how it ended.

## 0.3.0

- `devpit-node screen` (or `pair --screen`): a page on 127.0.0.1 to pair, change
  this node's settings and see what stays on the computer.
- `devpit-node config show|set`: the settings only this computer changes, in one
  place, with the Claude Code profile agents use.
- `devpit-node unpair`: revokes the node's token, deletes it and the key, and
  ends its sessions.
- The web is told the node's permission levels and what `doctor` finds.
- A finished session is closed, and one idle for 30 minutes too (the web sets
  how long, or never): never while it works, waits on a prompt, left work
  running or was just typed in. The next message to it opens it again in the
  same conversation.
- Closing a session, or a turn, ends every program it started. One that detached
  itself is left running and named by `devpit-node status`; it is ended too when
  the folder or the permission level is no longer allowed.
- A turn whose CLI says nothing for 10 minutes is ended, and its agent is free.
- After a crash, the next start ends what the turns left running.
- The web is told what each session uses of memory and processor.
- A devpit tool the cloud takes more than 10 seconds to answer is no longer cut
  off.
- Agents can use the services you connected on the web (Gmail, GitHub...), each
  only those you gave it. Reading runs; anything that writes waits for your
  approval, and the node checks the cloud's signature on it.
- The web lists the MCP servers of your own Claude Code, by name only, and you
  choose which an agent does without: those are not started for it.
- NanoBots' reasoning runs here: the cloud collects, and a Claude Code process
  with no tool, no MCP server, none of your settings and an empty folder reads
  what was collected and answers in the fields asked for. Agents can run one,
  answer its question, or propose one for you to confirm.
- A permission prompt reaches the web with what the session wants to run: the
  tool, the whole command or what an edit changes, the folder and branch, its
  kind and what made it ask. It only said "Claude needs your permission".
  Passwords, tokens and keys the node can tell are hidden before it leaves the
  computer. A command that seems to have one in it is not sent at all: the web
  opens the session for you to read it there. What an agent may approve for you
  stays the same.
- A prompt whose option takes two lines, or that is taller than the terminal, can
  be answered from the web.
- Security: text that names a file with `@`, in a message, a mail or a memory, no
  longer makes Claude Code read that file. It did so in turns and sessions, for
  any file of yours and without asking.
- Security: a read that follows a repository's links out of the session's folder
  (`grep -R`, `rg -L`, `cat link/../file`), or takes a file name joined to a flag,
  is asked about. It could run unasked under an allow rule of yours, or with an
  agent's yes. `rg` is asked about too: it prints what a repository's linked
  `.ignore` leads to. A `git` read is asked about when its repository starts above the
  session's folder.
- Security: an Assistant held to some folders can no longer create an agent that
  works in all of them.
- Security: an agent's yes to a permission prompt can no longer land on another
  command made of the same words.
- A project's page shows its repository: branch, latest commits, how many paths
  changed and pull requests, read here with your own git and `gh` when you open
  it. Nothing is fetched or changed, and no program the repository names is run.
- The Assistant can make a project of a folder this computer allows.
- `devpit-node approvals`: the key your approvals are signed with, and
  `trust-key` to take a new one.
- `devpit-node status` shows the sessions and turns that run now. It showed those
  of the last time the connection changed.
- What does not fit now waits its turn instead of being refused: first what you
  asked for, then agents, schedules and the rest. One place is kept for you, and
  nothing new starts while the computer is short of memory.
- How many sessions and turns run at once is worked out from the computer.
  `devpit-node config set limits.sessions|limits.turns|limits.extractions`
  changes it; the web may only choose less.
- Looking after idle sessions costs one question to tmux every 5 seconds,
  whatever their number.
- `devpit-node status`, the local page and the web say what the node itself
  costs: memory, processor, how late its timers run, what waits to start and what
  the computer is short of.
- When tmux stops answering, the node goes on and says so, and takes its sessions
  up again when tmux answers.
- With the disk full nothing new starts, and the reason is given.
- After a long time offline, what waited reaches the web: sent all at once it
  made the cloud drop the connection, and was lost.
- A message sent to a session while tmux hangs is no longer lost: it is typed
  once tmux answers, or the session says it needs a look.
- No message to a session is typed while a permission prompt or a menu is on its
  screen, where its Enter would answer it. It waits for the answer.
- A long output of a tool is shown by its start and its end.
- A node that stops between a message to a session and its Enter says so when it
  is back, instead of showing the session at work for good.

## 0.2.0

- The node runs as a service: your own on a desktop (`systemd --user`, started
  at boot), or a server's under its own account. It is started again whenever
  it stops, and tmux sessions outlive its restarts.
- `--env prod|dev`: production and a local devpit Agents side by side, with
  nothing shared. Production is the default cloud.
- `devpit-node update`, checked against the release's checksums, goes back to
  the previous version by itself when the new one does not come up.
- `devpit-node doctor` checks everything the node needs and prints how to fix
  each thing.
- Installers for Linux (`node.sh`) and for Windows through WSL2 (`windows.ps1`).
- The node refuses to run as root, and a server's sessions cannot use `sudo`.
- Pairing with another account ends the sessions the first one opened.
- A permission prompt keeps one id, so an answer to it is no longer refused as
  closed now and then.
- An agent may approve only plain reads for the operator; every edit asks the
  operator.
