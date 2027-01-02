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

### Four kinds
| Kind | What the person does | Where | How "done" is checked |
|---|---|---|---|
| `steps` | something on a service's own site | there; says done on the web, any device | it cannot be by devpit: the agent is told it is the person's word, to check by itself |
| `secret` | types one key that an MCP server of the agent's profile names | this page alone | asked without the key, the server refuses; asked with it, it does not. Anything else is `unchecked` |
| `service` | types the key of a service that has no MCP server, for calls the node makes | this page alone | one read at the service: refused without the key, not with it. Anything else is `unchecked` |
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
- An action never changes once it is here. What is typed, ticked and saved is bound to all that was
  on the screen: another action under the same id is another, with empty fields. A new one goes last,
  and for a moment after one goes, which moves the others, no click counts.

### Where the value goes
From the page to this computer's memory, to the server at that one origin for the check, and to
`secrets.json`. The check follows no redirect, and what the server answers is neither shown, logged
nor sent. The value goes in no message, log, error, argument or file besides. Refused by the server,
it is not kept. Not checked (no network, or a server that does not look at the key), it is kept only on a
second click, and the cloud is told so.

The page is a process of its own. It does the check and the save, so the value passes through no
other, and leaves the outcome in a private file; the node reads it, and confirms in its store.

### A key of a service, used and never read
Many services have an API and no MCP server here. An agent that needs one asks for the key as a
`service` action, and then asks the node for each call. It never holds the key.

- **The address is a suggestion.** Here the agent does write it: one https host in its plain ASCII
  form, with no port, user, path or final dot, and never an IP. The page shows it whole in the
  largest text, as "suggested by the agent". For a host this computer never sent a
  key to, the person types it whole, as no list says under which names anyone may have one, before anything is kept; for one it knows,
  they tick it. Another address means declining, and another action.
- **How the key goes is the person's choice**: `Authorization: Bearer`, or one header by name. The
  agent may suggest the name. Refused are those that steer the request or end in logs (`Host`,
  `Cookie`, `User-Agent`, `Referer`, `Content-*`, `X-Forwarded-*`, method overrides and the like).
  Never in the address.
- **It is kept apart**, in `services.json` (0600), not in the store profiles name: no
  `${secret:NAME}` reaches it, so neither a profile nor the cloud can have it sent elsewhere. It
  belongs to this pairing: unpairing erases it, and so does its last day.
- **For whom.** The agent that asked, in the task it asked in; with no task there is no such action.
  A tick on the page makes it all the work of that agent, its sessions included. The node knows from
  the turn itself what began it, and refuses a schedule, a message of another agent, a person of a
  team, a NanoBot and a status check. A report of work it gave out may read, and never writes without a
  click. Two agents that need one service are two keys.
  A session may read with a key of all the work whatever opened it, a schedule too, and each of its
  writes asks.
- **For how long.** The person picks 1, 7, 30 or 90 days, 7 unless they say. The cloud may end it
  sooner, when the task ends; it can never make it longer. The page lists the keys, with what each is
  for and when it was last used, and removes one at once.
- **The call.** `service_call` takes the host, method, path, query and a JSON or text body. The
  methods are `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`. The agent gives no header. What is
  sent is exactly what was asked: a path that parses to another, holds dot segments, an encoded
  slash, a backslash, `#` or a control character is refused, and so is a query or a body that
  overrides the method. Every address the name has must be the internet's, the connection goes to the
  one checked, and the certificate is checked for that host: no variable turns that off, though the
  person's own may add an authority, as a company's network needs. No redirect is followed: the agent is told there was one.
- **Reading is free, unless the person says not**, on the page. The shape of a call decides, as no
  list holds every word of a write: a `GET` or `HEAD` is a read only when its path goes from things
  to things (`/v1/zones/7/records`) and each part of its query says how to look at them. A path that
  ends in a word nobody knows, a name in the query nobody knows (`?rotate=1`) and a name that is an
  order (`?action=`) ask, and so does any word of a write, read as often encoded as it is and
  whatever its capitals. In doubt it asks: some plain reads get a click. A service that changes
  something on a `GET` that looks like a read still does. A text that is searched for may hold a
  word of a write, if not one that erases or an order to a database.
- **Writing asks first**, for exactly what will go: a signed approval of its own kind (ADR-0003), one
  use, bound to the digest of the calls, the task and the key itself. None is pre-approved. Writes of
  one step go in one request of up to ten, except `DELETE`, which goes alone. Node and cloud both
  refuse to ask for what the card cannot show whole. The use is spent before the first call; the
  first that is not a 2xx ends it, and nothing is repeated.
- **Or the person lets it write, in that task alone.** A choice on the page, off unless they turn it
  on beside the address: for one hour and fifty writes by this node's clock and count, only in turns
  the person began, or that tell of what they did with this very key and bring nobody else's words
  (`serviceKey` in the turn's input), with no file or picture in them. `DELETE` asks always, and so does what reads as an erasure
  or a batch. What protects is that it is off, turned on only here, and for a short time. The page says that it can change **and delete** whatever
  the key can, also if something the agent reads tells it to. Not together with "all its work". Only
  the page has it: no message of the cloud's asks for it, and the tool has no argument for it.
- **What comes back** is the status, the kind and the body, marked as data, with no header. The key
  is hidden in it before it is cut: as it is, in hex, in base64 wherever it starts, as a URL writes
  it, and as JSON, a program or a page of the web escapes it, up to three deep; the rest stays to the
  letter. The end of an answer too long to come whole is left out, as a key could begin there. A key of fewer than 12 characters is not taken: it
  could be guessed by what comes back hidden. In turns, sessions and NanoBots it is hidden as the others are, before any text is cut.
- **The check** reads one path the agent suggests, shown on the page, under the same rules.

What does not hold: a service may have a `GET` that changes something under a harmless name. What an
agent knows can leave in the path of a read, to that host. A service that gives the key back in a
form of its own shows it to the agent. **Who has the cloud can use a kept key at its host, reading
and, as the clicks are signed there, writing, while it lasts**; it never sees the key nor takes it
elsewhere. Whoever runs as the person's account can read `services.json`, as said below.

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
