import { spawn } from "node:child_process";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const server = spawn(process.execPath, ["dist/src/http.js", "--config", "config/projects.yaml"], {
  cwd: process.cwd(),
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});

let serverErrors = "";
server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => {
  serverErrors += chunk;
});

async function waitForHealth() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch("http://127.0.0.1:3100/healthz");
      if (response.ok) return;
    } catch {
      // Retry while the child process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`HTTP server did not become ready.\n${serverErrors}`);
}

try {
  await waitForHealth();
  const client = new Client({ name: "http-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3100/mcp"));
  await client.connect(transport);
  const tools = await client.listTools();
  const inspection = await client.callTool({
    name: "inspect_repository",
    arguments: { repo_path: "D:/server05/trunk2" },
  });
  process.stdout.write(`${JSON.stringify({ toolNames: tools.tools.map((tool) => tool.name), inspection }, null, 2)}\n`);
  await client.close();
} finally {
  if (server.exitCode === null) server.kill();
  await new Promise((resolve) => server.once("close", resolve));
  if (serverErrors) process.stderr.write(serverErrors);
}
