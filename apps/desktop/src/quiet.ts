/**
 * Imported before Electrobun, which under Bun looks 60 times a second at a
 * queue of messages from its pages. The window is a page of the node's own,
 * over HTTP, and sends none: once a minute leaves the app at rest.
 */
const every = globalThis.setInterval;
globalThis.setInterval = ((run: () => void, ms?: number, ...rest: unknown[]) =>
  every(run, ms === 16 ? 60_000 : ms, ...rest)) as typeof setInterval;
