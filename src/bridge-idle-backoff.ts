/**
 * Idle backoff for Paperclip's sandbox callback bridge on the SSM transport.
 *
 * The bridge polls its request queue on the remote host every 100ms for the
 * whole life of a run, and on this driver every poll is an SSM `SendCommand`.
 * That is 10 calls/second per run, which drains the account's Run Command
 * quota and makes unrelated SSM calls (including the next run's lease
 * acquisition) fail with "Rate exceeded".
 *
 * The bridge awaits each command before it polls again, so delaying a bridge
 * command here slows the bridge's loop exactly as a longer poll interval
 * would. Nearly all polls are idle: an agent spends most of a run thinking,
 * not calling back. So the delay grows only while bridge commands keep
 * coming back empty, and drops to zero as soon as one returns output (a
 * request file was listed or read), so a burst of callbacks still drains at
 * the bridge's full speed.
 *
 * Only a command's result is inspected, never its text, so a change to the
 * host's listing script cannot break this. An empty, successful result is
 * treated as idle; that also covers the response write after each request,
 * which costs at most one base-interval delay on the following poll.
 *
 * The worst case is added latency on the first callback after an idle
 * stretch, bounded by `maxDelayMs`. Keep `maxDelayMs` plus one SSM round trip
 * well under the bridge's 10s per-iteration timeout.
 */

export const BRIDGE_IDLE_BASE_DELAY_MS = 100;
export const BRIDGE_IDLE_MAX_DELAY_MS = 2_000;

export interface BridgeCommandOutcome {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
}

export class BridgeIdleBackoff {
  /** Consecutive idle results per key. A key is absent while it is busy. */
  private readonly idleCounts = new Map<string, number>();

  constructor(
    private readonly baseDelayMs = BRIDGE_IDLE_BASE_DELAY_MS,
    private readonly maxDelayMs = BRIDGE_IDLE_MAX_DELAY_MS,
  ) {}

  /** Delay to apply before the next bridge command for `key`. */
  delayMs(key: string): number {
    const idle = this.idleCounts.get(key) ?? 0;
    if (idle === 0) return 0;
    return Math.min(this.baseDelayMs * 2 ** (idle - 1), this.maxDelayMs);
  }

  /** Record a bridge command's result for `key`. */
  record(key: string, outcome: BridgeCommandOutcome): void {
    const idle = !outcome.timedOut && outcome.exitCode === 0 && outcome.stdout.trim() === "";
    if (!idle) {
      this.idleCounts.delete(key);
      return;
    }
    // Cap the counter once it has reached the ceiling so it cannot grow without bound.
    const next = (this.idleCounts.get(key) ?? 0) + 1;
    this.idleCounts.set(key, Math.min(next, 32));
  }
}
