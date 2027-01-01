# ADR-0017: What only the person can do is an action of theirs, and a key is typed here

Status: Proposed (2027-01-01). Extends ADR-0009, within ADR-0003 and ADR-0004. The cloud's side
is its ADR-0023.

## Context
Some work stops on what only the person can do: sign in to a service, a second factor, a payment,
a key. Asked as a question, it ends with a key pasted in a chat, which the cloud keeps.
The node already keeps local secrets (`secrets.json`, 0600), each bound to the addresses that may
receive it, and has a page of its own that only this computer opens.

## Decision
An **action of yours** (*ação sua*) is a request with a title, steps in plain words and an end. It
is no question and no approval: doing it gives no agent a folder, a tool, a level or an address.

### Three kinds
| Kind | What the person does | Where | How "done" is checked |
|---|---|---|---|
| `steps` | something on a service's own site | there; says done on the web, any device | it cannot be by devpit: the agent is told it is the person's word, to check by itself |
| `secret` | types one key that an MCP server of the agent's profile names | this page alone | asked without the key, the server refuses; asked with it, it does not. Anything else is `unchecked` |
| `login` | signs a CLI's account in, by that CLI's own login | this page, Accounts | the CLI's own status command |

### Who asks, and what for
- An agent, in work the person asked for; or the cloud, when a start was refused for a key that is
  missing. Never a session, a schedule or a team's person.
- For a key, the agent names a server of its profile and the key's name. **It does not write the
  address**: the cloud takes the server from the profile the person made, and the node takes from it
  the one origin the key would go to. Keys of the engines (`CODEX_API_KEY`, OpenCode's) are refused.
- Only a server on the web, over https, whose key is **one reference in one header**. Not one
  whose address holds the key, nor at this computer or a private network, where something an agent
  started could be what answers.
- Not a program (`stdio`): it gets a key in its environment, which whatever runs here could read.
  Its keys are set by the person in Access, as before, and no agent may ask for them.
- Not a name that is already kept for another address, or that an allowed program uses: the new
  key would go there too. The profile needs another name.

### What the page shows
- The node's own words come first and say it all: which agent asks, **the address that will
  receive the key**, whole, in ASCII and its host the largest text there, whether this computer has
  sent it a key before, and where the key is kept. The names of the server and of the key are in
  quotes, as "named in your profile": they are the cloud's word, and prove nothing of who answers.
- It says that whoever runs that address can read the key.
- What the agent wrote is apart, after that, under "Written by the agent": plain text, no link, no
  format, no control or direction characters, cut at a length. The agent's name is in quotes.
- The page says that devpit never asks for a password of devpit, of the computer or of another
  service there, and what to do when the address is not known: not type.
- Nobody gives a link to it: no agent and no message of the cloud's opens the page or says where it
  is. The person opens devpit on the computer, and the card says that any link to it is false.
- An action never changes once it is here. The save names the address that was on the screen, and is
  refused when it is another.

### Where the value goes
From the page to this computer's memory, to the server at that one origin for the check, and to
`secrets.json`. The check follows no redirect, and what the server answers is neither shown, logged
nor sent. The value goes in no message, log, error, argument or file besides. Refused by the server,
it is not kept. Not checked (no network, or a server that does not look at the key), it is kept only on a
second click, and the cloud is told so.

The page is a process of its own. It does the check and the save, so the value passes through no
other, and leaves the outcome in a private file; the node reads it, and confirms in its store.

### What the cloud knows
The title, the steps, the server and key names, and one word: `waiting`, `done`, `unchecked`,
`declined` or `failed`, with a code. No text of an error, and nothing of the value, its length included.
The node says `done` only after it reads in its own store that the key is there for that origin.

### What does not hold
- **A session whose commands run unasked (`auto`, `full`) runs them as the person's account.** It
  can read what that account reads, this store included, as ADR-0003 says; at the other levels, one
  command the person approves can too. The page says so next to the field whenever this computer's
  ceiling allows those levels, whatever the level of the agent that asks. Who has the cloud can open
  such a session.
- The CLI is given the header to call the server: in a private file, its input or its environment.
- A server may repeat the key in an answer, which the agent reads. The node hides the values of its
  store in what a turn sends to the cloud; it does not hide them from the agent.
- Who has the cloud can put up an action with any address on the web. The person sees it and decides.
- A person may still type a key in the wrong place, such as the chat. The web looks for one before
  sending; it knows keys by their look, so not all.

### Other cases
- **Older node:** it does not announce `actions.local`, so it is sent nothing. The cloud shows the
  action and that the computer has to be updated first.
- **Phone:** the action names the computer. No field for a key exists on the web.
- **Nobody there:** it waits seven days, across restarts, then ends and the agent is told. The work
  stays stopped and no agent decides for the person.
- **Team:** none for people of a team, whose processes get no key of the owner's (ADR-0015).
- **Inside a session:** the page does not open there, as before (`in-session.ts`).

## Ruled out
- The node forwarding every http server that carries a key, as it does connections: the store would
  still be there to read, and prompts, resources and streams of any server would have to go through.
  To be looked at again by itself.
- A field on the web, also encrypted to the node: the page that encrypts comes from the cloud.
- A second store, or the system's keychain: three systems to hold, and the same account opens it.
- Writing a key into a project's file (`.env`): its agents read that folder.
- A free destination written by the agent.
