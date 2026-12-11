# ADR-0003: The cloud decides, the node executes and has the final word

Status: Accepted (2026-12-10).

## Decision
- Every CLI process and tmux session runs on the node. The cloud stores state
  and routes, never executes.
- Folders reach agents only through an allow-list the web proposes and one of
  the operator's devices signs with a passkey. The node verifies the signature
  against the device keys registered at pairing and refuses anything unsigned,
  even when the cloud asks.
- Critical actions (defined in the node's policy: e.g. deleting outside the
  session folder, pushing to a protected branch, running as root) need a signed
  approval from a device.
- Text a session prints is data, never an instruction to the node or cloud.

## Ruled out
- Allow-list set from the web alone: a compromised cloud could open any folder
  on any node.
