# ADR-0003: The cloud decides, the node executes and has the final word

Status: Accepted (2026-12-10).

## Decision
- Every CLI process and tmux session runs on the node. The cloud stores state
  and routes, never executes.
- Folders reach agents only through an allow-list the web proposes and one of
  the operator's devices signs with a passkey. The node verifies the signature
  against the device keys registered at pairing and refuses anything unsigned,
  even when the cloud asks. (Amended 2026-12-11: see below.)
- Critical actions (defined in the node's policy: e.g. deleting outside the
  session folder, pushing to a protected branch, running as root) need a signed
  approval from a device.
- Text a session prints is data, never an instruction to the node or cloud.

## Ruled out
- Allow-list set from the web alone: a compromised cloud could open any folder
  on any node.

## Amendment (2026-12-11): where device keys come from
Device keys are not taken from the pairing answer: a key only the cloud
vouches for is not a trust root, since a compromised cloud could hand the node
its own key and then sign any allow-list. Pairing (ADR-0011) carries no device
keys. A device is enrolled on a node by a later flow the node verifies itself
(for example a code shown on the node and confirmed on the device, or a device
addition signed by an already enrolled device). Until a device is enrolled,
the node refuses every signed allow-list and approval and keeps its local
allow-list (`devpit-node folders`).
