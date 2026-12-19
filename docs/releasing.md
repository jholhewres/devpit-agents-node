# Releasing

A release is a `v*` tag: set the version in `apps/daemon/package.json`, give it a
section in `CHANGELOG.md` and push the tag. `release.yml` tests, builds, signs and
publishes the files.

## The signing key

Releases are signed with one Ed25519 key, as `ssh-keygen` makes it. Its public
half is in `apps/daemon/src/signature.ts` and `install/node.sh`, so in every
node installed. The private half is in no repository and no log. It is the secret
`RELEASE_SIGNING_KEY` of the GitHub environment `release`, which only the jobs
that sign may use. They run no dependency's code.

Set it once, from the computer that has the key:

```
gh api -X PUT repos/OWNER/REPO/environments/release
gh secret set RELEASE_SIGNING_KEY --env release --repo OWNER/REPO < release-key
```

Who can push a `v*` tag can have anything signed, so before setting the secret, in
the repository's settings: limit that environment to the branch `main` and the
tags `v*`, ask for a reviewer on it, and add a ruleset that says who may create
those tags. Keep a copy of the key outside GitHub: without it no installed
node takes another release. Without the secret the workflow stops before it
publishes anything.

To change the key, add the new public half after the old one, with a comma, in
`install/node.sh` and as a second entry in `signature.ts`. Release that version
signed with the old key. Sign the next ones with the new, and take the old out
once the nodes have updated.

## Windows

`release.yml` builds Windows' two files on a Windows computer: the binary an
update takes (`devpit-node-windows-x64.exe`) and the installer a person
downloads (`devpit-agents-setup.exe`, from `install/windows/setup.iss` with Inno
Setup 6). Both are in the signed `SHA256SUMS`. Neither has a certificate of
Windows' own, so SmartScreen warns whoever opens the installer.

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

## A build of your own

```
bun run release --targets linux-x64
devpit-node update --from dist/release --unsigned --force
```

`--unsigned` is taken only with a folder. `--sign KEYFILE --keys "ssh-ed25519 ..."`
makes a release signed with, and trusting, a key of your own, for tests.
