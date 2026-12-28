# ADR-0010: Optional features, devflow first

Status: Accepted (2026-12-11).

## Decision
- A **feature** is an optional capability the operator switches on per account,
  agent or project (folder). Off by default.
- A feature is declared by a manifest in the cloud: id, name, description,
  settings schema, what it needs on the node (binaries, versions) and what it
  adds to a process: MCP servers, CLI plugins or skills, hooks, prompt
  additions, extra devpit Agents MCP tools, and UI panels in the web.
- The node installs and checks what a feature needs (`devpit-node doctor`
  reports it) and wires it into the processes where it is on. The cloud shows
  the feature's state in the task timeline.
- **devflow** (`github.com/jholhewres/devflow`, the operator's evidence-gated
  engineering flow: briefing → context → plan → execution → review → attack →
  completion) is the first feature. When on for a technical agent or a project:
  - sessions there get the devflow MCP and skills;
  - the brief follows devflow's stages;
  - a session's `report(done)` is accepted only with a passing devflow gate,
    and the gate's evidence is attached to the report;
  - the web shows the work item, its stage and its gate.
- Amended 2026-12-22: until the feature above exists, the node has one tool of devflow's,
  `devflow_status`, offered to the Assistant and to technical agents only while the
  operator has devflow installed on that computer. It runs devflow in a folder the caller
  may use and gives back what it said. It only reads: no rule, schema or prompt of
  devflow's is in the core.
- Amended 2026-12-28: beside devflow's words the node adds one thing of its own, apart from the
  data: a session sets devflow up, through devflow's MCP server, and never the person in a terminal.
- Features never weaken the core rules: the devpit Agents MCP stays mandatory,
  the allow-list and approvals still apply.
