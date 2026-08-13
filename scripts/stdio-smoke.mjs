import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "stdio-smoke", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/src/stdio.js", "--config", "config/projects.yaml"],
  cwd: process.cwd(),
  stderr: "pipe",
});

let serverErrors = "";
transport.stderr?.setEncoding?.("utf8");
transport.stderr?.on("data", (chunk) => {
  serverErrors += String(chunk);
});

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const projects = await client.callTool({ name: "list_projects", arguments: {} });
  process.stdout.write(`${JSON.stringify({ toolNames: tools.tools.map((tool) => tool.name), projects }, null, 2)}\n`);
} finally {
  await client.close();
  if (serverErrors) process.stderr.write(serverErrors);
}
