import { spawn, type ChildProcess } from "node:child_process";

export interface ProcessTerminationResult {
  target: "none" | "process" | "process_group";
  escalated: boolean;
  durationMs: number;
}

interface ProcessTerminationOptions {
  platform?: NodeJS.Platform;
  graceMs?: number;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => true;
}

function isMissingProcess(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ESRCH";
}

export async function terminateProcessTree(
  child: ChildProcess,
  options: ProcessTerminationOptions = {},
): Promise<ProcessTerminationResult> {
  const startedAt = Date.now();
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 2_000;
  const killProcess = options.killProcess ?? process.kill;
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return { target: "none", escalated: false, durationMs: Date.now() - startedAt };
  }
  if (platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
    return { target: "process", escalated: true, durationMs: Date.now() - startedAt };
  }

  const processGroupId = -child.pid;
  try {
    killProcess(processGroupId, "SIGTERM");
  } catch (error) {
    if (!isMissingProcess(error)) throw error;
    return { target: "process_group", escalated: false, durationMs: Date.now() - startedAt };
  }
  await new Promise((resolve) => setTimeout(resolve, graceMs));
  try {
    killProcess(processGroupId, 0);
  } catch (error) {
    if (!isMissingProcess(error)) throw error;
    return { target: "process_group", escalated: false, durationMs: Date.now() - startedAt };
  }
  try {
    killProcess(processGroupId, "SIGKILL");
  } catch (error) {
    if (!isMissingProcess(error)) throw error;
  }
  return { target: "process_group", escalated: true, durationMs: Date.now() - startedAt };
}
