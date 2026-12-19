# ADR-0012: Specialists are packages devpit signs and the node checks

Status: Accepted (2026-12-19).

A **Specialist** is a ready-made agent that devpit makes and maintains and that
runs on the operator's computer. The first one attacks code in an isolated
environment, with devflow as its engine.

## Decision

### The package
- A package is data, never a program. It holds:
  - its id, version, name and a line about it;
  - its instructions;
  - its **job**: the name of something the node knows how to do (`devflow.attack`).
    A job the node does not know is refused;
  - the tools its reader may use, from a closed list (`read`);
  - what to install: a tool the node knows, its exact version, and the size and
    SHA-256 of its archive for each platform. The address is the node's own;
  - where Docker is the sandbox, the container images a project's tests run in:
    Docker's official ones only, each by its exact digest and with its size;
  - its limits: the permission level it needs and the most time a run may take;
  - the number of the newest withdrawal list when it was signed.
- The schema is strict: a field the node does not know is refused, so what is
  checked is all that was signed.
- A version never changes. A fix is a new version.

### The signature
- Ed25519 over the package's canonical JSON, whose `kind` is part of what is
  signed, so a signature for one purpose is never good for another.
- The public keys are built into the node, two at most. The cloud carries
  packages and cannot name a key. This is another key than the one approvals
  are signed with and than any a node release is signed with.
- The private key is made on the maintainer's computer, outside any repository,
  0600. It is never in the cloud, in CI, in a test or in a log. Tests make a
  key of their own each time.
- The node keeps the signed package as it came and checks it again at every use.

### Approval
- Installing a version and each run need the operator's click, signed by the
  cloud with the approvals key (ADR-0003): for this computer, good for five
  minutes, used once. The one to install names the package's digest. The one to
  run names the version, the agent, the folder and the paths. The Assistant
  cannot give either.
- Two signatures, two questions: devpit's says what the package is, and the
  operator's click says that it may run here.

### No new power
- The folder and every path in it must be, links followed, on the node's
  allow-list and in the agent's scope. An order that does not say the scope is
  refused.
- A level above the node's ceiling is refused, never lowered.
- Pushes, deploys, production, deletions and root stay the operator's.

### Withdrawal
- devpit signs one list of withdrawn versions with the same key. Its number only
  goes up and the node keeps the highest it has seen: an older list is refused.
  A later list only adds to the one before; the signing script holds to that.
- A withdrawn version is not installed and does not run. A run in progress is
  ended.
- A package names the list number it needs, so a newer package cannot come
  without the withdrawals known when it was signed.

### Going back
- The node keeps the last three versions installed of each Specialist. A run
  names its version, so going back is running the earlier one, with nothing to
  download. A withdrawn version cannot be gone back to.

## If the key leaks or is lost
- **Leaked:** whoever has it can sign a package, but still needs the cloud or
  the operator's click to have one installed, and a package can only name jobs
  and tools the node has. The way out is a node release that drops the key and
  carries a new one; packages are signed again. Until a computer updates, it
  trusts the old key.
- **Lost:** what is installed keeps running, and nothing new can be signed nor
  withdrawn until a node release carries a new key. The second place is for a
  spare, so that the change can be made ahead of time.
- The key's backup is the maintainer's to keep, apart from this computer.

## What this does not cover
- The public key is as safe as the node's own binary. Until releases are signed,
  a taken-over release could change it.
- A cloud that hides a withdrawal list keeps a computer on the list it has,
  until a newer package or list reaches it.
- Another program of the same account can change the node itself.

## Ruled out
- Trusting the approvals key for packages: the cloud holds it, and a taken-over
  cloud could then write a Specialist.
- A package with commands or download addresses: each would be one more thing a
  mistake in signing could run.
- A key the cloud names the first time (as approvals have): it cannot hold
  against the cloud itself.
- This replaces, for Specialists only, the cloud-side manifest of ADR-0010.
