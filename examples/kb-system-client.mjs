import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const endpoint = process.env.CODE_MCP_URL ?? "http://127.0.0.1:3100/mcp";
const repoPath = process.argv[2] ?? "D:/server05/trunk2";
const question = process.argv.slice(3).join(" ") || "分析错误码11050的定义、触发位置和调用链";
const analysisTimeoutMs = Number(process.env.CODE_MCP_CLIENT_TIMEOUT_MS ?? 660_000);

function textContent(result) {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function requireSuccess(toolName, result) {
  const text = textContent(result);
  if (result.isError === true) {
    const code = text.match(/^错误码：([A-Z_]+)/m)?.[1] ?? "UNKNOWN_TOOL_ERROR";
    throw new Error(`${toolName} failed [${code}]\n${text}`);
  }
  return text;
}

const client = new Client({ name: "kb-system", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(new URL(endpoint));

try {
  await client.connect(transport);

  const projects = await client.callTool({ name: "list_projects", arguments: {} });
  process.stderr.write(`${requireSuccess("list_projects", projects)}\n\n`);

  const inspection = await client.callTool({
    name: "inspect_repository",
    arguments: { repo_path: repoPath },
  });
  process.stderr.write(`${requireSuccess("inspect_repository", inspection)}\n\n`);

  const analysis = await client.callTool(
    {
      name: "analyze_codebase",
      arguments: { repo_path: repoPath, question, mode: "analyze" },
    },
    { timeout: analysisTimeoutMs },
  );

  // stdout仅输出完整Markdown，便于kb_system直接入库；诊断信息写入stderr。
  process.stdout.write(`${requireSuccess("analyze_codebase", analysis)}\n`);
} finally {
  await client.close();
}
