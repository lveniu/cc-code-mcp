import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { bootstrap } from "../dist/src/bootstrap.js";

const { serverFactory } = await bootstrap("config/projects.yaml");
const server = serverFactory();
const client = new Client({ name: "live-analysis-smoke", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.callTool({
    name: "analyze_codebase",
    arguments: {
      repo_path: "D:/server05/trunk2",
      question: "这是MCP透传链路测试。不要调用任何工具，不要读写文件，只返回Markdown一级标题：MCP_LIVE_OK。",
      mode: "analyze",
    },
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.isError === true || result.content[0]?.type !== "text" || !result.content[0].text.includes("MCP_LIVE_OK")) {
    process.exitCode = 1;
  }
} finally {
  await client.close();
  await server.close();
}
