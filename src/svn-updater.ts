import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

import { BusinessError } from "./errors.js";
import { terminateProcessTree } from "./process.js";
import type { RegisteredProject } from "./project-registry.js";

export interface ProjectUpdater {
  update(
    project: RegisteredProject,
    requestSignal: AbortSignal,
    context?: ProjectUpdateContext,
  ): Promise<ProjectUpdateTiming | undefined>;
}

export interface ProjectUpdateContext {
  requestId: string;
  logEvent: (event: Record<string, unknown>) => void;
}

export interface ProjectUpdateTiming {
  totalMs: number;
  infoMs: number;
  revertMs: number;
  cleanupMs: number;
  updateMs: number;
  statusMs: number;
}

export class SvnUpdater implements ProjectUpdater {
  async update(
    project: RegisteredProject,
    requestSignal: AbortSignal,
    context?: ProjectUpdateContext,
  ): Promise<ProjectUpdateTiming | undefined> {
    if (!project.svn.updateBeforeAnalysis) return undefined;

    const totalStartedAt = Date.now();
    const timing = { infoMs: 0, revertMs: 0, cleanupMs: 0, updateMs: 0, statusMs: 0 };
    const logEvent = context?.logEvent ?? ((event: Record<string, unknown>) => console.error(JSON.stringify(event)));
    const commonEvent = {
      ...(context ? { request_id: context.requestId } : {}),
      project_id: project.id,
      project_code: project.code,
    };
    logEvent({ event: "svn_started", ...commonEvent });
    const timeoutSignal = AbortSignal.timeout(project.svn.timeoutMs);
    const signal = AbortSignal.any([requestSignal, timeoutSignal]);
    const username = project.svn.usernameEnv ? process.env[project.svn.usernameEnv] : project.svn.username;
    const password = project.svn.passwordEnv ? process.env[project.svn.passwordEnv] : undefined;
    if (project.svn.usernameEnv && !username) {
      throw new BusinessError(
        "SVN_UPDATE_FAILED",
        `缺少SVN账号环境变量：${project.svn.usernameEnv}`,
        "请为MCP服务进程配置项目指定的SVN账号环境变量。",
      );
    }
    if (project.svn.passwordEnv && !password) {
      throw new BusinessError(
        "SVN_UPDATE_FAILED",
        `缺少SVN密码环境变量：${project.svn.passwordEnv}`,
        "请为MCP服务进程配置项目指定的SVN密码环境变量。",
      );
    }
    if (project.svn.updatePaths.length === 0) {
      throw new BusinessError(
        "SVN_UPDATE_FAILED",
        "未配置SVN更新路径。",
        "请为项目配置svn.update_paths；服务不会默认更新整个工作副本。",
      );
    }
    if (project.svn.expectedUrl) {
      const startedAt = Date.now();
      const actualUrl = (
        await this.runCommand(
          project,
          [...project.svn.prefixArgs, "info", "--show-item", "url", "."],
          signal,
          requestSignal,
        )
      ).trim();
      timing.infoMs = Date.now() - startedAt;
      logEvent({ event: "svn_phase_completed", ...commonEvent, phase: "info", duration_ms: timing.infoMs });
      const normalizeUrl = (value: string): string => value.replace(/\/+$/u, "");
      if (normalizeUrl(actualUrl) !== normalizeUrl(project.svn.expectedUrl)) {
        throw new BusinessError(
          "SVN_UPDATE_FAILED",
          "SVN工作副本地址与项目配置不一致。",
          "请检查项目root和svn.expected_url，避免更新错误项目。",
        );
      }
    }
    if (project.svn.conflictPolicy === "server_wins") {
      const revertStartedAt = Date.now();
      await this.runCommand(
        project,
        [...project.svn.prefixArgs, "revert", "--recursive", "--remove-added", ...project.svn.updatePaths],
        signal,
        requestSignal,
      );
      timing.revertMs = Date.now() - revertStartedAt;
      logEvent({ event: "svn_phase_completed", ...commonEvent, phase: "revert", duration_ms: timing.revertMs });
      const cleanupTargets = await this.findCleanupTargets(project);
      if (cleanupTargets.length > 0) {
        const cleanupStartedAt = Date.now();
        await this.runCommand(
          project,
          [
            ...project.svn.prefixArgs,
            "cleanup",
            "--remove-unversioned",
            "--remove-ignored",
            ...cleanupTargets,
          ],
          signal,
          requestSignal,
        );
        timing.cleanupMs = Date.now() - cleanupStartedAt;
        logEvent({ event: "svn_phase_completed", ...commonEvent, phase: "cleanup", duration_ms: timing.cleanupMs });
      }
    }
    const updateArgs = [
      ...project.svn.prefixArgs,
      "update",
      "--non-interactive",
      ...(username ? ["--username", username] : []),
      ...(password ? ["--password-from-stdin", "--no-auth-cache"] : []),
      ...(project.svn.ignoreExternals ? ["--ignore-externals"] : []),
      ...project.svn.updatePaths,
    ];
    const updateStartedAt = Date.now();
    await this.runCommand(project, updateArgs, signal, requestSignal, password ? `${password}\n` : undefined);
    timing.updateMs = Date.now() - updateStartedAt;
    logEvent({ event: "svn_phase_completed", ...commonEvent, phase: "update", duration_ms: timing.updateMs });
    const statusStartedAt = Date.now();
    const status = await this.runCommand(
      project,
      [
        ...project.svn.prefixArgs,
        "status",
        "--quiet",
        ...(project.svn.ignoreExternals ? ["--ignore-externals"] : []),
        ...project.svn.updatePaths,
      ],
      signal,
      requestSignal,
    );
    timing.statusMs = Date.now() - statusStartedAt;
    logEvent({ event: "svn_phase_completed", ...commonEvent, phase: "status", duration_ms: timing.statusMs });
    const hasConflict = status
      .split(/\r?\n/u)
      .some((line) => line[0] === "C" || line[1] === "C" || line[6] === "C");
    if (hasConflict) {
      throw new BusinessError(
        "SVN_UPDATE_FAILED",
        "SVN更新后工作副本存在冲突。",
        "请先由项目维护者检查并解决SVN冲突；服务不会自动cleanup、revert或选择冲突版本。",
      );
    }

    const result = { ...timing, totalMs: Date.now() - totalStartedAt };
    logEvent({
      event: "svn_update_completed",
      ...commonEvent,
      conflict_policy: project.svn.conflictPolicy,
      duration_ms: result.totalMs,
      info_ms: result.infoMs,
      revert_ms: result.revertMs,
      cleanup_ms: result.cleanupMs,
      update_ms: result.updateMs,
      status_ms: result.statusMs,
    });
    return result;
  }

  private async findCleanupTargets(project: RegisteredProject): Promise<string[]> {
    const root = project.realRoot ?? project.root;
    const directories: string[] = [];
    for (const target of project.svn.updatePaths) {
      try {
        if ((await stat(path.join(root, target))).isDirectory()) directories.push(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return directories;
  }

  private async runCommand(
    project: RegisteredProject,
    args: string[],
    signal: AbortSignal,
    requestSignal: AbortSignal,
    stdinText?: string,
  ): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      let child: ChildProcess;
      let settled = false;
      let aborted = false;
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;

      const settleReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const settleResolve = (stdout: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(stdout);
      };
      const onAbort = (): void => {
        aborted = true;
        void terminateProcessTree(child);
      };
      const cleanup = (): void => signal.removeEventListener("abort", onAbort);

      try {
        child = spawn(project.svn.executable, args, {
          cwd: project.realRoot ?? project.root,
          detached: process.platform !== "win32",
          shell: false,
          windowsHide: true,
          env: process.env,
          stdio: [stdinText ? "pipe" : "ignore", "pipe", "pipe"],
        });
      } catch (error) {
        settleReject(
          new BusinessError(
            "SVN_NOT_FOUND",
            "无法启动SVN客户端。",
            "请检查项目svn.executable配置及服务账号的SVN安装。",
            { cause: error },
          ),
        );
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });
      if (stdinText) child.stdin?.end(stdinText, "utf8");
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= 4 * 1024 * 1024) stdoutChunks.push(Buffer.from(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes <= 64 * 1024) stderrChunks.push(Buffer.from(chunk));
      });
      child.once("error", (error) => {
        settleReject(
          new BusinessError(
            "SVN_NOT_FOUND",
            "无法启动SVN客户端。",
            "请检查项目svn.executable配置及服务账号的SVN安装。",
            { cause: error },
          ),
        );
      });
      child.once("close", (exitCode) => {
        if (aborted) {
          settleReject(
            requestSignal.aborted
              ? new BusinessError("REQUEST_CANCELLED", "SVN更新已被客户端取消。", "如需继续，请重新发起请求。")
              : new BusinessError(
                  "SVN_UPDATE_FAILED",
                  `SVN更新超过 ${Math.round(project.svn.timeoutMs / 1000)} 秒。`,
                  "请检查SVN服务、工作副本状态，或调整项目svn.timeout_ms。",
                ),
          );
          return;
        }
        if (exitCode !== 0) {
          const command = this.commandName(project, args);
          const diagnostic = this.sanitizeDiagnostic(Buffer.concat(stderrChunks).toString("utf8"));
          const suffix = diagnostic ? `：${diagnostic}` : "";
          settleReject(
            new BusinessError(
              "SVN_UPDATE_FAILED",
              `SVN命令 ${command} 失败（退出码 ${exitCode ?? "unknown"}）${suffix}`,
              "请根据具体SVN诊断检查命令参数、认证、网络或工作副本状态。",
            ),
          );
          return;
        }
        if (stdoutBytes > 4 * 1024 * 1024) {
          settleReject(
            new BusinessError(
              "SVN_UPDATE_FAILED",
              "SVN命令输出超过安全上限。",
              "请检查工作副本状态是否异常或包含过多变更。",
            ),
          );
          return;
        }
        settleResolve(Buffer.concat(stdoutChunks).toString("utf8"));
      });

      if (signal.aborted) onAbort();
    });
  }

  private commandName(project: RegisteredProject, args: string[]): string {
    return args[project.svn.prefixArgs.length] ?? "unknown";
  }

  private sanitizeDiagnostic(stderr: string): string {
    return stderr
      .replace(/\/\/[^/\s:@]+:[^@\s/]+@/gu, "//<redacted>@")
      .replace(/(--password(?:=|\s+))\S+/giu, "$1<redacted>")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 2_000);
  }
}
