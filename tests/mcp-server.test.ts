import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { ClaudeRunner } from "../src/claude-runner.js";
import { ProjectRegistry } from "../src/project-registry.js";
import { createCodeMcpServer } from "../src/server.js";
import { createTestConfig, createTestProject } from "./helpers.js";

const fakeClaude = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));

async function withClient() {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-server-"));
  await createTestProject(root);
  const config = createTestConfig(root);
  const registry = await ProjectRegistry.create(config);
  const runner = new ClaudeRunner({
    executable: process.execPath,
    prefixArgs: [fakeClaude],
    hardTimeoutMs: config.defaults.hard_timeout_ms,
    maxOutputBytes: config.defaults.max_output_bytes,
    globalConcurrency: config.defaults.max_concurrency,
    upstreamRetryDelaysMs: [],
  });
  const server = createCodeMcpServer({ config, registry, runner });
  const client = new Client({ name: "code-mcp-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { root, server, client };
}

test("MCP lists the three stable tools", async () => {
  const { server, client } = await withClient();
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      ["analyze_codebase", "inspect_repository", "list_projects"],
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP inspects a project and directly returns the Claude Markdown report", async () => {
  const { root, server, client } = await withClient();
  try {
    const inspection = await client.callTool({ name: "inspect_repository", arguments: { repo_path: root } });
    assert.equal(inspection.isError, undefined);
    assert.equal(inspection.content[0]?.type, "text");
    if (inspection.content[0]?.type === "text") assert.match(inspection.content[0].text, /项目已具备/);

    const analysis = await client.callTool({
      name: "analyze_codebase",
      arguments: { repo_path: root, question: "分析测试模块", mode: "analyze" },
    });
    assert.equal(analysis.isError, undefined);
    assert.equal(analysis.content[0]?.type, "text");
    if (analysis.content[0]?.type === "text") {
      assert.match(analysis.content[0].text, /^# Fake analysis report/);
      assert.match(analysis.content[0].text, /分析测试模块/);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP returns a safe retryable error when Claude upstream is overloaded", async () => {
  const { root, server, client } = await withClient();
  try {
    const analysis = await client.callTool({
      name: "analyze_codebase",
      arguments: { repo_path: root, question: "UPSTREAM_BUSY_TEST", mode: "analyze" },
    });

    assert.equal(analysis.isError, true);
    assert.equal(analysis.content[0]?.type, "text");
    if (analysis.content[0]?.type === "text") {
      assert.match(analysis.content[0].text, /错误码：CLAUDE_UPSTREAM_BUSY/);
      assert.match(analysis.content[0].text, /HTTP 529/);
      assert.match(analysis.content[0].text, /稍后重试/);
      assert.doesNotMatch(analysis.content[0].text, /trace-id|server-side issue/iu);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
