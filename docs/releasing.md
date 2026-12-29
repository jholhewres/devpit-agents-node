# Releasing

A release is a `v*` tag: set the version in `apps/daemon/package.json`, give it a
section in `CHANGELOG.md` and push the tag. `release.yml` tests, builds, signs and
publishes the files, in two steps. When something in `apps/desktop` changed since the last
release, set `APP_WINDOW` in `apps/daemon/src/release.ts` to the new version too: older
apps then offer the new package.

1. **Linux and Windows.** `publish` puts out their programs, the installers and the
   protocol, with `SHA256SUMS-early` signed. The release `newest` then names the version.
   It is not the latest release yet.
2. **The Mac.** GitHub may take hours to find a Mac, and nothing above waits for it.
   When `mac` has made its programs and `mac-check` has passed the tests on a Mac with
   Apple silicon, `whole` adds them with `SHA256SUMS`, signed, for every file. The release
   is the latest one from then on.

| Who looks | Where | What it takes |
| --- | --- | --- |
| The installer and `devpit-node update` on Linux and Windows | `newest`, then the latest | The newer of the two |
| The same on a Mac | The latest | The last release that has the Mac's programs |
| Any node up to 0.3.29 | The latest | The same: it never sees one without the Mac's |
| A node that updates itself | The latest, once let out | As below |

No signed file is ever written again. What `newest` says is a hint and not signed: the
release it names is checked as any other, and one older than the latest is not taken.

If `mac` or `mac-check` finds no computer, run it again: `gh run rerun RUN --failed`.
What is out stays out, and only the Mac's part runs. If `whole` then does not find the
programs in the cache, make them again: `gh run rerun --job ID`, with the id of `mac` from
`gh run view RUN --json jobs`. A test that really fails there needs a new version: a run
again tests the same code.

## Before the tag: the real CLIs

CI has no CLI of a vendor's, so these run by hand, on Linux, before each tag and whenever the
node takes a new version of Claude Code, Codex or OpenCode. They use a throwaway profile and a
model of the test's: no account.

```
DEVPIT_TEST_REAL_CLAUDE=1 bun test packages/core/test/real-told-tools.test.ts \
  packages/core/test/real-own-tools.test.ts
DEVPIT_TEST_REAL_CODEX=1 DEVPIT_TEST_REAL_OPENCODE="$(command -v opencode)" \
  bun test packages/core/test/real-told-engines.test.ts
```

The first also fails when Claude Code no longer runs the node's `devpit` server in place of one
of the person's with that name.

## The signing key

Releases are signed with one Ed25519 key, as `ssh-keygen` makes it. Its public
half is in `apps/daemon/src/signature.ts` and `install/node.sh`, so in every
node installed. The private half is in no repository and no log. It is the secret
`RELEASE_SIGNING_KEY` of the GitHub environment `release`, which only the jobs
that sign may use. They run no dependency's code.

Who can push a `v*` tag can have anything signed. So the environment is limited to
the branch `main` and the tags `v*`, and a ruleset lets only an administrator of
the repository create, move or delete those tags. No release waits for a reviewer.

The secret is put there from the computer that has the key:

```
gh secret set RELEASE_SIGNING_KEY --env release --repo OWNER/REPO < release-key
```

Keep a copy of the key outside GitHub: without it no installed
node takes another release. Without the secret the workflow stops before it
publishes anything.

### The reserve key

Nodes trust two keys: the one in GitHub, and a reserve nobody uses until
the first is lost or leaks. Without a reserve, losing the key leaves every installed node
with no way to update but by hand. The reserve is made where it will be kept, apart
from the first, and only its public half comes here:

```
ssh-keygen -t ed25519 -C devpit-node-reserve -f devpit-node-reserve
cut -d ' ' -f 1,2 devpit-node-reserve.pub
```

The line the second command prints goes into `RELEASE_KEYS`, as a second entry in
`apps/daemon/src/signature.ts` and after a comma in `install/node.sh`. A test fails
when the two differ. The reserve rescues only the nodes that run a version with it,
so it goes in before the first signed release: the release workflow stops
without two keys. A reserve with a passphrase is
signed with on its own computer, or has it taken out (`ssh-keygen -p`) before it
becomes the secret.

### When the key is lost

1. Put the reserve in the secret `RELEASE_SIGNING_KEY`, from the computer that has it:

   ```
   gh secret set RELEASE_SIGNING_KEY --env release --repo OWNER/REPO < devpit-node-reserve
   ```

2. Have a new reserve made, and publish a release that trusts those two.

Nodes take it as any other: they trust the reserve already.

### When the key leaks

Who has it still needs to change the release's files on GitHub, or to come between
a computer and GitHub. Until a node updates, it goes on trusting the leaked key.

1. Take back the GitHub access that leaked with it, and put the reserve in the secret.
2. Publish a release that trusts the reserve and a new one, and no more the leaked key.
3. Let it out to all at once (`percent=100`), and once more two hours later: one
   signed with the leaked key may be dated up to an hour ahead, and win over yours
   until then. Tell the operators of servers, whose
   nodes do not update themselves.

### From a version before signatures

Those versions look only at the checksums, whose files kept their names and format.
So they take the first signed release as any other, when `devpit-node update` is run
by hand: none of them updates itself. From then on a node refuses what is not signed.

## Windows

`release.yml` builds Windows' two files on a Windows computer: the binary an
update takes (`devpit-node-windows-x64.exe`) and the installer a person
downloads (`devpit-agents-setup.exe`, from `install/windows/setup.iss` with Inno
Setup 6). Both are in the signed `SHA256SUMS`. Neither has a certificate of
Windows' own, so SmartScreen warns whoever opens the installer.

## The app

`release.yml` also builds the desktop app for Linux x64, `devpit-agents-linux-x64.deb`, under one
name in every release: `releases/latest/download/devpit-agents-linux-x64.deb` is always the
latest, from when `whole` has passed: until then the link gives the release before, or nothing
if that one had no app. It is in the signed checksums and has the node's version. An installed app does not
update itself: it updates the node, and a newer package is installed over it.

What builds it comes from outside npm. `apps/desktop/scripts/tools.ts` takes only files with the
digests written there, and the build then runs with no network. A new version of Electrobun needs
new digests: the script prints what it got, to be compared with a second computer's.

A release waits for its app. If only the app cannot be built, and the node cannot wait, take out
in a commit the job `app`, what `build` and `linux` do with it, and `--with dist/desktop`.

## Letting it out

A new release reaches only who runs `devpit-node update` or installs it. The
nodes that update themselves wait for a rollout, a small signed file in the
latest release that says how many computers of a hundred may take it:

```
gh workflow run rollout.yml -f version=1.2.3 -f percent=10
gh workflow run rollout.yml -f version=1.2.3 -f percent=100
gh workflow run rollout.yml -f version=1.2.3 -f percent=0     # holds it back
```

Each computer draws its own place and keeps it for that version, so a larger
share includes the smaller one. Holding a release back stops the computers that
have not taken it yet. One that has keeps it: publish a newer release to fix it.
A rollout does not tell Linux from macOS, and a release runs its tests on Linux and
on a Mac with Apple silicon, not on Intel: open one only once main's CI is green on
both Macs. Linux waits too. What is new on a Mac is announced (README, changelog, the
release's notes) only then.

## A build of your own

```
bun run release --targets linux-x64
devpit-node update --from dist/release --unsigned --force
```

`--unsigned` is taken only with a folder. `--sign KEYFILE --keys "ssh-ed25519 ..."`
makes a release signed with, and trusting, a key of your own, for tests.
