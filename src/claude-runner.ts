import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import type { AppConfig } from "./config.js";
import { ConcurrencyLimiter } from "./concurrency.js";
import { BusinessError } from "./errors.js";
import { terminateProcessTree } from "./process.js";
import type { RegisteredProject } from "./project-registry.js";
import type { ProjectUpdater } from "./svn-updater.js";

export interface ClaudeRunResult {
  markdown: string;
  durationMs: number;
  timing: ClaudeRunTiming;
}

export interface ClaudeRunTiming {
  requestId: string;
  projectQueueMs: number;
  globalQueueMs: number;
  svnTotalMs: number;
  claudeSpawnMs: number;
  claudeFirstOutputMs: number;
  claudeTotalMs: number;
  totalMs: number;
}

export interface ClaudeRunnerOptions {
  executable: string;
  prefixArgs: string[];
  hardTimeoutMs: number;
  maxOutputBytes: number;
  globalConcurrency: number;
  upstreamRetryDelaysMs?: number[];
  environment?: NodeJS.ProcessEnv;
  projectUpdater?: ProjectUpdater;
  logEvent?: (event: Record<string, unknown>) => void;
}

interface AbortState {
  code: "TOOL_TIMEOUT" | "REQUEST_CANCELLED" | "RESULT_TOO_LARGE";
  message: string;
  action: string;
}

const MAX_CLAUDE_STDERR_BYTES = 64 * 1024;
const DEFAULT_UPSTREAM_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

class ClaudeUpstreamBusyError extends BusinessError {
  constructor(readonly diagnostic: string) {
    super(
      "CLAUDE_UPSTREAM_BUSY",
      "Claude上游模型繁忙（HTTP 529，服务码 1305）。",
      "这是临时上游容量问题，MCP将自动退避重试；若重试后仍失败，请稍后重试并检查Claude服务状态。",
    );
  }
}

function isClaudeUpstreamBusy(stderr: string): boolean {
  const diagnostic = stderr.replace(/\s+/gu, " ").trim();
  const hasHttp529 = /(?:API Error:\s*)?529\b/iu.test(diagnostic);
  const hasBusySignal =
    /\[1305\]/u.test(diagnostic) ||
    /访问量过大|稍后再试|overload(?:ed)?|server-side issue/iu.test(diagnostic);
  return hasHttp529 && hasBusySignal;
}

function safeDiagnostic(value: string): string {
  return value
    .replace(/\s+/gu, " ")
    .replace(/(token|password|passwd|secret|api[_ -]?key)\s*[=:]\s*[^ ]+/giu, "$1=<redacted>")
    .replace(/[A-Za-z]:\\[^ ]+/gu, "<path>")
    .trim()
    .slice(0, 1_000);
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout;
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveAutoExecutable(): string {
  if (process.platform !== "win32") return "claude";

  const appData = process.env.APPDATA;
  if (appData) {
    const nativeExecutable = path.join(
      appData,
      "npm",
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "bin",
      "claude.exe",
    );
    if (existsSync(nativeExecutable)) return nativeExecutable;
  }
  return "claude.exe";
}

export function resolveClaudeLaunch(
  executable: string,
  args: string[],
  platform = process.platform,
): { command: string; args: string[] } {
  // Linux deployments may use a wrapper such as claude-glm-cli.sh.  A .sh
  // file is not directly executable on every host (and shell:false is
  // intentional), so invoke it explicitly through bash while preserving the
  // argument boundary and stdin contract.
  if (platform !== "win32" && executable.toLowerCase().endsWith(".sh")) {
    return { command: "/bin/bash", args: [executable, ...args] };
  }
  return { command: executable, args };
}

export function createClaudeRunnerOptions(config: AppConfig): ClaudeRunnerOptions {
  return {
    executable: config.claude.executable === "auto" ? resolveAutoExecutable() : config.claude.executable,
    prefixArgs: config.claude.prefix_args,
    hardTimeoutMs: config.defaults.hard_timeout_ms,
    maxOutputBytes: config.defaults.max_output_bytes,
    globalConcurrency: config.defaults.max_concurrency,
    upstreamRetryDelaysMs: DEFAULT_UPSTREAM_RETRY_DELAYS_MS,
  };
}

function buildPrompt(project: RegisteredProject, question: string): string {
  const allowedDirectories =
    project.allowedDirs.length > 0 ? project.allowedDirs.map((value) => `- ${value}`).join("\n") : "- 未配置";
  const allowedFiles =
    project.allowedFiles.length > 0 ? project.allowedFiles.map((value) => `- ${value}`).join("\n") : "- 未配置";
  const excluded = project.excludeDirs.length > 0 ? project.excludeDirs.map((value) => `- ${value}`).join("\n") : "- 无";
  const allowlistMode = project.allowedDirs.length > 0 || project.allowedFiles.length > 0;
  return `/${project.skill} ${question.trim()}\n\n[项目上下文]\n- project_id: ${project.id}\n- project_code: ${project.code}\n- repo_path: ${project.root.replaceAll("\\", "/")}\n\n[代码访问白名单]\n${allowlistMode ? "只允许读取、搜索和引用下列目录、文件；不得访问白名单以外的项目内容。" : "未配置白名单，允许分析项目根目录，但仍必须遵守排除目录。"}\n允许目录：\n${allowedDirectories}\n允许文件：\n${allowedFiles}\n\n[最高优先级排除目录]\n即使位于白名单中，以下目录及其子目录也不得读取、搜索、引用或作为结论依据：\n${excluded}\n\n[MCP只读调用约束]\n- 只返回完整的Markdown分析报告，不要解释调用过程。\n- 不要创建、修改或删除任何文件，不要把报告写入项目目录。\n- 不要构建、启动、部署、热更新或提交代码。\n- 关键结论必须给出真实源码或日志路径与行号；证据不足时明确说明。`;
}

export class ClaudeRunner {
  private readonly globalLimiter: ConcurrencyLimiter;
  private readonly projectLimiters = new Map<string, ConcurrencyLimiter>();
  private readonly environment: NodeJS.ProcessEnv;
  private readonly logEvent: (event: Record<string, unknown>) => void;
  private readonly upstreamRetryDelaysMs: number[];

  constructor(private readonly options: ClaudeRunnerOptions) {
    this.globalLimiter = new ConcurrencyLimiter(options.globalConcurrency);
    this.environment = options.environment ?? {
      ...process.env,
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    };
    this.logEvent = options.logEvent ?? ((event) => console.error(JSON.stringify(event)));
    this.upstreamRetryDelaysMs = options.upstreamRetryDelaysMs ?? DEFAULT_UPSTREAM_RETRY_DELAYS_MS;
  }

  async run(
    project: RegisteredProject,
    question: string,
    requestSignal: AbortSignal,
    requestId: string = crypto.randomUUID(),
  ): Promise<ClaudeRunResult> {
    const totalStartedAt = Date.now();
    const timeoutMs = Math.min(project.timeoutMs, this.options.hardTimeoutMs);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([requestSignal, timeoutSignal]);
    const projectLimiter = this.getProjectLimiter(project);
    let releaseProject: (() => void) | undefined;
    let releaseGlobal: (() => void) | undefined;

    try {
      const projectQueueStartedAt = Date.now();
      releaseProject = await projectLimiter.acquire(signal);
      const projectQueueMs = Date.now() - projectQueueStartedAt;
      const globalQueueStartedAt = Date.now();
      releaseGlobal = await this.globalLimiter.acquire(signal);
      const globalQueueMs = Date.now() - globalQueueStartedAt;
      this.logEvent({
        event: "analysis_queue_acquired",
        request_id: requestId,
        project_id: project.id,
        project_queue_ms: projectQueueMs,
        global_queue_ms: globalQueueMs,
      });
      const svnTiming = await this.options.projectUpdater?.update(project, signal, {
        requestId,
        logEvent: this.logEvent,
      });
      const result = await this.execute(project, buildPrompt(project, question), signal, timeoutSignal, requestId);
      return {
        ...result,
        timing: {
          requestId,
          projectQueueMs,
          globalQueueMs,
          svnTotalMs: svnTiming?.totalMs ?? 0,
          claudeSpawnMs: result.timing.claudeSpawnMs,
          claudeFirstOutputMs: result.timing.claudeFirstOutputMs,
          claudeTotalMs: result.timing.claudeTotalMs,
          totalMs: Date.now() - totalStartedAt,
        },
      };
    } finally {
      releaseGlobal?.();
      releaseProject?.();
    }
  }

  private getProjectLimiter(project: RegisteredProject): ConcurrencyLimiter {
    let limiter = this.projectLimiters.get(project.id);
    if (!limiter) {
      limiter = new ConcurrencyLimiter(project.maxConcurrency);
      this.projectLimiters.set(project.id, limiter);
    }
    return limiter;
  }

  private async execute(
    project: RegisteredProject,
    prompt: string,
    signal: AbortSignal,
    timeoutSignal: AbortSignal,
    requestId: string,
  ): Promise<ClaudeRunResult> {
    const maxAttempts = this.upstreamRetryDelaysMs.length + 1;
    let attempt = 1;
    while (true) {
      try {
        return await this.executeAttempt(project, prompt, signal, timeoutSignal, requestId, attempt, maxAttempts);
      } catch (error) {
        // Preserve the operation-specific abort reason even if process-tree
        // cleanup runs long enough for the overall timeout to fire as well.
        if (
          error instanceof BusinessError &&
          (error.code === "REQUEST_CANCELLED" || error.code === "RESULT_TOO_LARGE")
        ) {
          throw error;
        }
        if (signal.aborted) {
          if (timeoutSignal.aborted) {
            throw new BusinessError(
              "TOOL_TIMEOUT",
              "Claude Code分析超过允许的总时长。",
              "请缩小日志范围、指定模块或函数后重试。",
            );
          }
          throw new BusinessError("REQUEST_CANCELLED", "分析请求已被客户端取消。", "如需继续，请重新发起请求。");
        }
        if (!(error instanceof ClaudeUpstreamBusyError) || attempt >= maxAttempts || signal.aborted) throw error;
        const delayMs = this.upstreamRetryDelaysMs[attempt - 1] ?? 0;
        this.logEvent({
          event: "claude_upstream_retry_scheduled",
          request_id: requestId,
          project_id: project.id,
          attempt,
          next_attempt: attempt + 1,
          max_attempts: maxAttempts,
          delay_ms: delayMs,
          diagnostic: error.diagnostic,
        });
        await waitForRetry(delayMs, signal);
        attempt += 1;
      }
    }
  }

  private async executeAttempt(
    project: RegisteredProject,
    prompt: string,
    signal: AbortSignal,
    timeoutSignal: AbortSignal,
    requestId: string,
    attempt: number,
    maxAttempts: number,
  ): Promise<ClaudeRunResult> {
    const startedAt = Date.now();
    const args = [
      ...this.options.prefixArgs,
      "-p",
      "--agent",
      project.agent,
      "--permission-mode",
      "dontAsk",
      "--no-session-persistence",
      "--output-format",
      "text",
      "--setting-sources",
      "user,project,local",
    ];

    return await new Promise<ClaudeRunResult>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        const launch = resolveClaudeLaunch(this.options.executable, args);
        child = spawn(launch.command, launch.args, {
          cwd: project.realRoot ?? project.root,
          detached: process.platform !== "win32",
          shell: false,
          windowsHide: true,
          env: this.environment,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        reject(
          new BusinessError(
            "CLAUDE_NOT_FOUND",
            "无法启动 Claude Code可执行文件。",
            "请检查 claude.executable 配置和服务账号的Claude Code安装。",
            { cause: error },
          ),
        );
        return;
      }

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let abortState: AbortState | undefined;
      let terminationPromise: Promise<void> | undefined;
      let settled = false;
      let spawnMs = 0;
      let firstOutputMs: number | undefined;

      const settleReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const settleResolve = (value: ClaudeRunResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const abort = (state: AbortState): void => {
        if (abortState) return;
        abortState = state;
        terminationPromise = terminateProcessTree(child)
          .then((result) => {
            this.logEvent({
              event: "process_tree_terminated",
              request_id: requestId,
              project_id: project.id,
              reason: state.code,
              target: result.target,
              escalated: result.escalated,
              duration_ms: result.durationMs,
              pid: child.pid,
            });
          })
          .catch((error: unknown) => {
            this.logEvent({
              event: "process_tree_termination_failed",
              request_id: requestId,
              project_id: project.id,
              reason: state.code,
              error_type: error instanceof Error ? error.name : "unknown",
              pid: child.pid,
            });
          });
      };

      const onAbort = (): void => {
        if (timeoutSignal.aborted) {
          abort({
            code: "TOOL_TIMEOUT",
            message: `Claude Code分析超过 ${Math.round((Date.now() - startedAt) / 1000)} 秒。`,
            action: "请缩小日志范围、指定模块或函数后重试。",
          });
        } else {
          abort({
            code: "REQUEST_CANCELLED",
            message: "分析请求已被客户端取消。",
            action: "如需继续，请重新发起请求。",
          });
        }
      };

      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
      };

      signal.addEventListener("abort", onAbort, { once: true });

      spawnMs = Date.now() - startedAt;
      this.logEvent({
        event: "claude_spawned",
        request_id: requestId,
        project_id: project.id,
        pid: child.pid,
        duration_ms: spawnMs,
        attempt,
        max_attempts: maxAttempts,
      });

      child.stdout.on("data", (chunk: Buffer) => {
        if (firstOutputMs === undefined) {
          firstOutputMs = Date.now() - startedAt;
          this.logEvent({
            event: "claude_first_output",
            request_id: requestId,
            project_id: project.id,
            duration_ms: firstOutputMs,
          });
        }
        stdoutBytes += chunk.length;
        if (stdoutBytes > this.options.maxOutputBytes) {
          abort({
            code: "RESULT_TOO_LARGE",
            message: "Claude Code返回的报告超过允许大小。",
            action: "请缩小分析范围，或由管理员调整 max_output_bytes。",
          });
          return;
        }
        stdoutChunks.push(Buffer.from(chunk));
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes <= MAX_CLAUDE_STDERR_BYTES) stderrChunks.push(Buffer.from(chunk));
      });

      child.once("error", (error) => {
        settleReject(
          new BusinessError(
            "CLAUDE_NOT_FOUND",
            "无法启动 Claude Code可执行文件。",
            "请检查 claude.executable 配置和服务账号的Claude Code安装。",
            { cause: error },
          ),
        );
      });

      child.once("close", async (exitCode) => {
        if (abortState) {
          await terminationPromise;
          settleReject(new BusinessError(abortState.code, abortState.message, abortState.action));
          return;
        }
        if (exitCode !== 0) {
          const stderr = Buffer.concat(stderrChunks).toString("utf8");
          const stdout = Buffer.concat(stdoutChunks).toString("utf8");
          if (isClaudeUpstreamBusy(`${stdout}\n${stderr}`)) {
            const diagnostic = safeDiagnostic(`${stdout}\n${stderr}`);
            this.logEvent({
              event: "claude_upstream_busy",
              request_id: requestId,
              project_id: project.id,
              attempt,
              max_attempts: maxAttempts,
              duration_ms: Date.now() - startedAt,
              phase: firstOutputMs === undefined ? "before_first_output" : "after_first_output",
              diagnostic,
            });
            settleReject(new ClaudeUpstreamBusyError(diagnostic));
            return;
          }
          settleReject(
            new BusinessError(
              "ANALYSIS_FAILED",
              `Claude Code执行失败（退出码 ${exitCode ?? "unknown"}）。`,
              "请检查项目Agent、SKILL和Claude Code认证状态后重试。",
            ),
          );
          return;
        }
        const markdown = Buffer.concat(stdoutChunks).toString("utf8").trim();
        if (!markdown) {
          settleReject(
            new BusinessError(
              "ANALYSIS_FAILED",
              "Claude Code执行成功但没有返回分析报告。",
              "请检查项目SKILL是否要求返回Markdown报告。",
            ),
          );
          return;
        }
        const claudeTotalMs = Date.now() - startedAt;
        settleResolve({
          markdown,
          durationMs: claudeTotalMs,
          timing: {
            requestId,
            projectQueueMs: 0,
            globalQueueMs: 0,
            svnTotalMs: 0,
            claudeSpawnMs: spawnMs,
            claudeFirstOutputMs: firstOutputMs ?? claudeTotalMs,
            claudeTotalMs,
            totalMs: claudeTotalMs,
          },
        });
      });

      child.stdin.once("error", (error) => {
        if (signal.aborted) return;
        settleReject(
          new BusinessError("ANALYSIS_FAILED", "无法向 Claude Code发送问题。", "请稍后重试。", { cause: error }),
        );
      });
      child.stdin.end(prompt, "utf8");

      if (signal.aborted) onAbort();
    });
  }
}
