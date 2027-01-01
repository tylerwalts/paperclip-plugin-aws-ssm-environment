import type { PluginLogger } from "@paperclipai/plugin-sdk";

/**
 * Where the driver's own messages go.
 *
 * A plugin worker's stdout is Paperclip's JSON-RPC channel, so `console.log` and
 * `console.info` never reach the host's log. `setup()` points this at `ctx.logger`,
 * whose lines Paperclip writes to its server log as `[plugin] …`. Until then, and in
 * tests, messages go to stderr, which Paperclip forwards as `[plugin stderr] …`.
 */
const stderrLogger: PluginLogger = {
  info: (message, meta) => console.error(format(message, meta)),
  warn: (message, meta) => console.error(format(message, meta)),
  error: (message, meta) => console.error(format(message, meta)),
  debug: () => {},
};

let current: PluginLogger = stderrLogger;

function format(message: string, meta?: Record<string, unknown>): string {
  return meta && Object.keys(meta).length > 0 ? `${message} ${JSON.stringify(meta)}` : message;
}

export function setLogger(logger: PluginLogger | null | undefined): void {
  current = logger ?? stderrLogger;
}

export const log: PluginLogger = {
  info: (message, meta) => current.info(message, meta),
  warn: (message, meta) => current.warn(message, meta),
  error: (message, meta) => current.error(message, meta),
  debug: (message, meta) => current.debug(message, meta),
};
