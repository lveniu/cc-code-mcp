import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { AppConfig } from "./config.js";
import type { ClaudeRunner } from "./claude-runner.js";
import { BusinessError, toToolError } from "./errors.js";
import type { ProjectInspection, ProjectRegistry, RegisteredProject } from "./project-registry.js";

export interface ServerDependencies {
  config: AppConfig;
  registry: ProjectRegistry;
  runner: ClaudeRunner;
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\r", " ").replaceAll("\n", " ");
}

function projectTable(projects: RegisteredProject[]): string {
  const rows = projects.map(
    (project) =>
      `| ${escapeTableCell(project.id)} | ${escapeTableCell(project.code)} | ${escapeTableCell(project.name)} | ${escapeTableCell(project.root.replaceAll("\\", "/"))} | ${escapeTableCell(project.agent)} | ${escapeTableCell(project.skill)} | ${project.svn.updateBeforeAnalysis ? "是" : "否"} |`,
  );
  return [
    "# 可用代码项目",
    "",
    "| project_id | code | 项目 | repo_path | Agent | SKILL | 分析前SVN更新 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `共 ${projects.length} 个已启用项目。调用 inspect_repository 或 analyze_codebase 时必须使用表中的完整 repo_path。`,
  ].join("\n");
}

function inspectionReport(inspection: ProjectInspection): string {
  const { project } = inspection;
  const status = (ready: boolean): string => (ready ? "可用" : "缺失");
  const lines = [
    `# 项目检查：${project.name}`,
    "",
    `- project_id：\`${project.id}\``,
    `- project_code：\`${project.code}\``,
    `- repo_path：\`${project.root.replaceAll("\\", "/")}\``,
    `- 目录访问：${inspection.accessible ? "正常" : "失败"}`,
    `- MODULE.md：${status(inspection.moduleFile)}`,
    `- Agent：${status(inspection.agentFile)}（\`${project.agent}\`）`,
    `- SKILL：${status(inspection.skillFile)}（\`${project.skill}\`）`,
    `- SVN工作副本：${status(inspection.svnWorkingCopy)}`,
    `- 分析前SVN更新：${project.svn.updateBeforeAnalysis ? "启用" : "关闭"}`,
    `- SVN账号：${project.svn.usernameEnv ? `环境变量 \`${project.svn.usernameEnv}\`` : project.svn.username ? `\`${project.svn.username}\`` : "服务账号认证缓存"}`,
    `- SVN地址：${project.svn.expectedUrl ? `\`${project.svn.expectedUrl}\`` : "由工作副本元数据决定"}`,
    `- SVN更新路径：${project.svn.updatePaths.length > 0 ? project.svn.updatePaths.map((value) => `\`${value}\``).join("、") : "未配置"}`,
    `- 本地冲突策略：${project.svn.conflictPolicy === "server_wins" ? "服务器版本优先（更新前清除本地变更）" : "发现冲突即失败"}`,
    `- 允许目录：${project.allowedDirs.length > 0 ? project.allowedDirs.map((value) => `\`${value}\``).join("、") : "未配置（允许整个项目）"}`,
    `- 允许文件：${project.allowedFiles.length > 0 ? project.allowedFiles.map((value) => `\`${value}\``).join("、") : "未配置"}`,
    `- 过滤目录：${project.excludeDirs.length > 0 ? project.excludeDirs.map((value) => `\`${value}\``).join("、") : "无"}`,
    `- 分析超时：${Math.round(project.timeoutMs / 1000)} 秒`,
    `- 项目并发上限：${project.maxConcurrency}`,
  ];
  if (inspection.warnings.length > 0) {
    lines.push("", "## 警告", "", ...inspection.warnings.map((warning) => `- ${warning}`));
  } else {
    lines.push("", "项目已具备调用 Claude Code进行分析的必要条件。");
  }
  return lines.join("\n");
}

export function createCodeMcpServer(dependencies: ServerDependencies): McpServer {
  const { config, registry, runner } = dependencies;
  const server = new McpServer({ name: "code-analysis-mcp", version: "0.1.0" });

  server.registerTool(
    "list_projects",
    {
      title: "列出可分析项目",
      description:
        "列出当前代码MCP允许访问的全部项目及其精确repo_path。项目不明确或需要分析多个项目时先调用；不要猜测或自行拼接服务器路径。",
      inputSchema: z.object({}),
    },
    async () => ({ content: [{ type: "text", text: projectTable(registry.listEnabled()) }] }),
  );

  server.registerTool(
    "inspect_repository",
    {
      title: "检查代码项目",
      description:
        "检查已注册项目目录是否可访问，以及配置的Claude Agent和SKILL是否存在。正式分析前或分析启动失败时使用；该工具不会调用Claude Code，也不会修改项目。",
      inputSchema: z.object({
        repo_path: z
          .string()
          .min(1)
          .max(2_048)
          .describe("项目注册表中的精确绝对根目录，例如 D:/server05/trunk2。"),
      }),
    },
    async ({ repo_path }) => {
      try {
        const inspection = await registry.inspect(repo_path);
        return { content: [{ type: "text", text: inspectionReport(inspection) }] };
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.registerTool(
    "analyze_codebase",
    {
      title: "分析代码项目",
      description:
        "在已注册项目根目录中启动一次独立的Claude Code只读分析，并原样返回项目SKILL生成的完整Markdown报告。适用于错误日志、错误码、代码逻辑、字段作用和调用链问题；不要用于修改代码、构建、部署或运行项目。",
      inputSchema: z.object({
        repo_path: z
          .string()
          .min(1)
          .max(2_048)
          .describe("项目注册表中的精确绝对根目录，例如 D:/server05/trunk2。"),
        question: z
          .string()
          .trim()
          .min(1)
          .max(config.defaults.max_question_chars)
          .describe("需要基于当前项目源码或日志回答的具体问题。应尽量包含模块、函数、错误码或日志路径。"),
        mode: z.literal("analyze").describe("第一阶段固定为 analyze。"),
      }),
    },
    async ({ repo_path, question }, context) => {
      const requestId = crypto.randomUUID();
      const startedAt = Date.now();
      try {
        const project = await registry.resolve(repo_path);
        await registry.assertAnalysisReady(project);
        console.error(
          JSON.stringify({ event: "analysis_started", request_id: requestId, project_id: project.id, tool: "analyze_codebase" }),
        );
        const runnerStartedAt = Date.now();
        const result = await runner.run(project, question, context.mcpReq.signal, requestId);
        const requestTotalMs = Date.now() - startedAt;
        console.error(
          JSON.stringify({
            event: "analysis_completed",
            request_id: requestId,
            project_id: project.id,
            tool: "analyze_codebase",
            duration_ms: requestTotalMs,
            validation_ms: runnerStartedAt - startedAt,
            runner_total_ms: result.timing.totalMs,
            project_queue_ms: result.timing.projectQueueMs,
            global_queue_ms: result.timing.globalQueueMs,
            svn_total_ms: result.timing.svnTotalMs,
            claude_spawn_ms: result.timing.claudeSpawnMs,
            claude_first_output_ms: result.timing.claudeFirstOutputMs,
            claude_total_ms: result.timing.claudeTotalMs,
            output_chars: result.markdown.length,
          }),
        );
        return { content: [{ type: "text", text: result.markdown }] };
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "analysis_failed",
            request_id: requestId,
            tool: "analyze_codebase",
            duration_ms: Date.now() - startedAt,
            error_code: error instanceof BusinessError ? error.code : "ANALYSIS_FAILED",
            error_type: error instanceof Error ? error.name : "unknown",
          }),
        );
        return toToolError(error);
      }
    },
  );

  return server;
}
