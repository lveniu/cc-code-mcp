import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ClaudeRunner, resolveClaudeLaunch } from "../src/claude-runner.js";
import { BusinessError } from "../src/errors.js";
import { ProjectRegistry } from "../src/project-registry.js";
import { SvnUpdater } from "../src/svn-updater.js";
import { createTestConfig, createTestProject } from "./helpers.js";

const fakeClaude = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const fakeSvn = fileURLToPath(new URL("./fixtures/fake-svn.mjs", import.meta.url));

test("Claude GLM shell wrapper is launched through bash on Linux", () => {
  assert.deepEqual(resolveClaudeLaunch("/opt/claude/claude-glm-cli.sh", ["-p", "--agent", "test"], "linux"), {
    command: "/bin/bash",
    args: ["/opt/claude/claude-glm-cli.sh", "-p", "--agent", "test"],
  });
  assert.deepEqual(resolveClaudeLaunch("claude.exe", ["-p"], "win32"), {
    command: "claude.exe",
    args: ["-p"],
  });
});

async function setupRunner(
  timeoutMs = 2_000,
  maxOutputBytes = 128 * 1024,
  enableSvn = false,
  logEvent?: (event: Record<string, unknown>) => void,
) {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-runner-"));
  await createTestProject(root);
  const config = createTestConfig(root, { timeout_ms: timeoutMs, max_output_bytes: maxOutputBytes });
  const definition = config.projects.test_project;
  if (!definition) throw new Error("missing test project");
  if (enableSvn) {
    definition.svn = {
      update_before_analysis: true,
      executable: process.execPath,
      prefix_args: [fakeSvn],
      username: "svn-reader",
      update_paths: ["src"],
      conflict_policy: "server_wins",
      ignore_externals: true,
      timeout_ms: 1_000,
    };
  }
  const registry = await ProjectRegistry.create(config);
  const project = await registry.resolve(root);
  const runner = new ClaudeRunner({
    executable: process.execPath,
    prefixArgs: [fakeClaude],
    hardTimeoutMs: config.defaults.hard_timeout_ms,
    maxOutputBytes,
    globalConcurrency: 2,
    upstreamRetryDelaysMs: [],
    projectUpdater: new SvnUpdater(),
    ...(logEvent ? { logEvent } : {}),
  });
  return { runner, project };
}

test("runner reports correlated queue, SVN, first-output, Claude and total timings", async () => {
  const events: Array<Record<string, unknown>> = [];
  const { runner, project } = await setupRunner(2_000, 128 * 1024, true, (event) => events.push(event));

  const result = await runner.run(project, "TIMING_TEST", new AbortController().signal, "timing-request-1");

  assert.equal(result.timing.requestId, "timing-request-1");
  assert.ok(result.timing.projectQueueMs >= 0);
  assert.ok(result.timing.globalQueueMs >= 0);
  assert.ok(result.timing.svnTotalMs >= 0);
  assert.ok(result.timing.claudeFirstOutputMs >= 0);
  assert.ok(result.timing.claudeTotalMs >= result.timing.claudeFirstOutputMs);
  assert.ok(result.timing.totalMs >= result.timing.svnTotalMs + result.timing.claudeTotalMs);
  assert.deepEqual(
    events.map((event) => event.event),
    [
      "analysis_queue_acquired",
      "svn_started",
      "svn_phase_completed",
      "svn_phase_completed",
      "svn_phase_completed",
      "svn_phase_completed",
      "svn_update_completed",
      "claude_spawned",
      "claude_first_output",
    ],
  );
  assert.ok(events.every((event) => event.request_id === "timing-request-1"));
});

test("runner sends the project skill prompt through stdin and returns Markdown", async () => {
  const { runner, project } = await setupRunner();
  const result = await runner.run(project, "分析登录流程", new AbortController().signal);

  assert.match(result.markdown, /^# Fake analysis report/);
  assert.match(result.markdown, /"--permission-mode","dontAsk"/);
  assert.doesNotMatch(result.markdown, /"--permission-mode","plan"/);
  assert.match(result.markdown, /\/test-skill 分析登录流程/);
  assert.match(result.markdown, /只返回完整的Markdown分析报告/);
  assert.match(result.markdown, /project_code: test/);
  assert.match(result.markdown, /只允许读取、搜索和引用下列目录、文件/);
  assert.match(result.markdown, /- AGENTS\.md/);
  assert.match(result.markdown, /generated\/cache/);
});

test("runner updates SVN with the configured account before each analysis", async () => {
  const { runner, project } = await setupRunner(2_000, 128 * 1024, true);
  await runner.run(project, "第一次分析", new AbortController().signal);
  const commands = (await readFile(path.join(project.root, ".svn-command-log.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(commands.map((args) => args[0]), ["revert", "cleanup", "update", "status"]);
  const firstArgs = JSON.parse(
    await readFile(path.join(project.root, ".svn-update-args.json"), "utf8"),
  ) as string[];
  assert.deepEqual(firstArgs, ["update", "--non-interactive", "--username", "svn-reader", "--ignore-externals", "src"]);

  await runner.run(project, "第二次分析", new AbortController().signal);
  const secondArgs = JSON.parse(
    await readFile(path.join(project.root, ".svn-update-args.json"), "utf8"),
  ) as string[];
  assert.deepEqual(secondArgs, firstArgs);
});

test("runner excludes configured file targets from server-wins cleanup", async () => {
  const { runner, project } = await setupRunner(2_000, 128 * 1024, true);
  await writeFile(path.join(project.root, "CLAUDE.md"), "test\n", "utf8");
  project.svn.updatePaths.push("CLAUDE.md");

  await runner.run(project, "分析文件目标", new AbortController().signal);

  const commands = (await readFile(path.join(project.root, ".svn-command-log.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as string[]);
  const cleanup = commands.find((args) => args[0] === "cleanup");
  assert.deepEqual(cleanup, ["cleanup", "--remove-unversioned", "--remove-ignored", "src"]);
  const update = commands.find((args) => args[0] === "update");
  assert.deepEqual(update?.slice(-2), ["src", "CLAUDE.md"]);
});

test("runner does not analyze stale code when SVN update fails", async () => {
  const { runner, project } = await setupRunner(2_000, 128 * 1024, true);
  project.svn.prefixArgs.push("FAIL_UPDATE");

  await assert.rejects(runner.run(project, "不应进入Claude", new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof BusinessError);
    assert.equal(error.code, "SVN_UPDATE_FAILED");
    assert.match(error.message, /SVN命令 update 失败/);
    assert.match(error.message, /E155007/);
    assert.match(error.message, /not a working copy directory/);
    return true;
  });
});

test("runner does not analyze a working copy with SVN conflicts", async () => {
  const { runner, project } = await setupRunner(2_000, 128 * 1024, true);
  project.svn.prefixArgs.push("REPORT_CONFLICT");

  await assert.rejects(
    runner.run(project, "不应分析冲突代码", new AbortController().signal),
    (error: unknown) => error instanceof BusinessError && error.code === "SVN_UPDATE_FAILED",
  );
});

test("runner stops a timed-out Claude process", async () => {
  const { runner, project } = await setupRunner(50);
  await assert.rejects(
    runner.run(project, "SLOW_TEST", new AbortController().signal),
    (error: unknown) => error instanceof BusinessError && error.code === "TOOL_TIMEOUT",
  );
});

test("runner stops a Claude process when the MCP client cancels", async () => {
  const { runner, project } = await setupRunner(2_000);
  const controller = new AbortController();
  const pending = runner.run(project, "SLOW_TEST", controller.signal);
  setTimeout(() => controller.abort(new Error("client cancelled")), 50);
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof BusinessError && error.code === "REQUEST_CANCELLED",
  );
});

test("runner stops output that exceeds the configured maximum", async () => {
  const { runner, project } = await setupRunner(2_000, 1_024);
  await assert.rejects(
    runner.run(project, "LARGE_TEST", new AbortController().signal),
    (error: unknown) => error instanceof BusinessError && error.code === "RESULT_TOO_LARGE",
  );
});

test("runner translates Claude HTTP 529 overload into a retryable business error", async () => {
  const { runner, project } = await setupRunner();

  await assert.rejects(runner.run(project, "UPSTREAM_BUSY_TEST", new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof BusinessError);
    assert.equal(error.code, "CLAUDE_UPSTREAM_BUSY");
    assert.match(error.message, /HTTP 529/);
    assert.match(error.message, /1305/);
    assert.match(error.action, /稍后重试/);
    return true;
  });
});

test("runner retries Claude HTTP 529 with bounded backoff and logs safe diagnostics", async () => {
  const events: Array<Record<string, unknown>> = [];
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-retry-"));
  await createTestProject(root);
  const config = createTestConfig(root);
  const registry = await ProjectRegistry.create(config);
  const project = await registry.resolve(root);
  const runner = new ClaudeRunner({
    executable: process.execPath,
    prefixArgs: [fakeClaude],
    hardTimeoutMs: config.defaults.hard_timeout_ms,
    maxOutputBytes: config.defaults.max_output_bytes,
    globalConcurrency: 2,
    upstreamRetryDelaysMs: [0, 0],
    logEvent: (event) => events.push(event),
  });

  await assert.rejects(runner.run(project, "UPSTREAM_BUSY_TEST", new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof BusinessError);
    assert.equal(error.code, "CLAUDE_UPSTREAM_BUSY");
    assert.match(error.action, /自动退避重试/);
    return true;
  });
  assert.equal(events.filter((event) => event.event === "claude_upstream_busy").length, 3);
  assert.equal(events.filter((event) => event.event === "claude_upstream_retry_scheduled").length, 2);
  const busy = events.find((event) => event.event === "claude_upstream_busy");
  assert.equal(typeof busy?.diagnostic, "string");
  assert.doesNotMatch(String(busy?.diagnostic), /secret|token|password/iu);
});

test("runner does not expose unknown Claude stderr diagnostics", async () => {
  const { runner, project } = await setupRunner();

  await assert.rejects(runner.run(project, "GENERIC_FAILURE_TEST", new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof BusinessError);
    assert.equal(error.code, "ANALYSIS_FAILED");
    assert.doesNotMatch(error.message, /secret|token|should-not-leak/iu);
    assert.doesNotMatch(error.action, /secret|token|should-not-leak/iu);
    return true;
  });
});
