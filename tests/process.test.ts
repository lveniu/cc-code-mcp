import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import test from "node:test";

import { terminateProcessTree } from "../src/process.js";

test("POSIX termination signals the detached process group and escalates after the grace period", async () => {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  child.pid = 4321;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    throw new Error("POSIX managed children must be terminated through their process group");
  };

  const signals: Array<{ target: number; signal: NodeJS.Signals | number }> = [];
  const killProcess = (target: number, signal: NodeJS.Signals | number = "SIGTERM"): true => {
    signals.push({ target, signal });
    if (signal === "SIGKILL") {
      child.signalCode = "SIGKILL";
      child.emit("close", null, "SIGKILL");
    }
    return true;
  };

  const result = await terminateProcessTree(child as unknown as ChildProcess, {
    platform: "linux",
    graceMs: 1,
    killProcess,
  });

  assert.deepEqual(signals, [
    { target: -4321, signal: "SIGTERM" },
    { target: -4321, signal: 0 },
    { target: -4321, signal: "SIGKILL" },
  ]);
  assert.equal(result.target, "process_group");
  assert.equal(result.escalated, true);
});
