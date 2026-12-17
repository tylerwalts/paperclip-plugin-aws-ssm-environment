import { describe, expect, it } from "vitest";
import { BridgeIdleBackoff } from "../bridge-idle-backoff.js";

const IDLE = { stdout: "", exitCode: 0, timedOut: false };
const BUSY = { stdout: "req-1.json\n", exitCode: 0, timedOut: false };

describe("BridgeIdleBackoff", () => {
  it("does not delay a key it has not seen", () => {
    expect(new BridgeIdleBackoff().delayMs("lease")).toBe(0);
  });

  it("doubles the delay on each idle result up to the ceiling", () => {
    const backoff = new BridgeIdleBackoff(100, 2_000);
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      backoff.record("lease", IDLE);
      delays.push(backoff.delayMs("lease"));
    }
    expect(delays).toEqual([100, 200, 400, 800, 1_600, 2_000, 2_000, 2_000]);
  });

  it("stays at the ceiling however long the bridge idles", () => {
    const backoff = new BridgeIdleBackoff(100, 2_000);
    for (let i = 0; i < 10_000; i++) backoff.record("lease", IDLE);
    expect(backoff.delayMs("lease")).toBe(2_000);
  });

  it("drops back to no delay as soon as a command returns output", () => {
    const backoff = new BridgeIdleBackoff();
    for (let i = 0; i < 6; i++) backoff.record("lease", IDLE);
    backoff.record("lease", BUSY);
    expect(backoff.delayMs("lease")).toBe(0);
  });

  it("does not treat a failed or timed-out command as idle", () => {
    // A failing bridge must not slow itself down further: the host already
    // fails the iteration, and SSM-level retries are the ssm-client's job.
    const backoff = new BridgeIdleBackoff();
    backoff.record("lease", IDLE);
    backoff.record("lease", { stdout: "", exitCode: 1, timedOut: false });
    expect(backoff.delayMs("lease")).toBe(0);
    backoff.record("lease", IDLE);
    backoff.record("lease", { stdout: "", exitCode: null, timedOut: true });
    expect(backoff.delayMs("lease")).toBe(0);
  });

  it("tracks each key on its own", () => {
    const backoff = new BridgeIdleBackoff(100, 2_000);
    backoff.record("a", IDLE);
    backoff.record("a", IDLE);
    backoff.record("b", BUSY);
    expect(backoff.delayMs("a")).toBe(200);
    expect(backoff.delayMs("b")).toBe(0);
  });
});
