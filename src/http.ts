import { createServer } from "node:http";

import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";

import { bootstrap, parseConfigPath } from "./bootstrap.js";
import { isLoopbackHost, validateHttpSecurity } from "./config.js";
import { isAuthorized, sendWebResponse, toWebRequest } from "./http-adapter.js";

const configPath = parseConfigPath(process.argv.slice(2));
const { config, serverFactory } = await bootstrap(configPath);
validateHttpSecurity(config);

const mcpHandler = createMcpHandler(serverFactory, {
  legacy: "stateless",
  responseMode: "auto",
  onerror: (error) => console.error(JSON.stringify({ event: "mcp_handler_error", error_type: error.name })),
});

const allowedHostnames = isLoopbackHost(config.server.host)
  ? localhostAllowedHostnames()
  : [config.server.host.toLowerCase()];
const allowedOrigins = isLoopbackHost(config.server.host)
  ? localhostAllowedOrigins()
  : config.server.allowed_origins.map((origin) => new URL(origin).hostname.toLowerCase());

const httpServer = createServer(async (incoming, outgoing) => {
  try {
    const requestUrl = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? "localhost"}`);
    if (requestUrl.pathname === config.server.health_path) {
      outgoing.statusCode = 200;
      outgoing.setHeader("content-type", "application/json; charset=utf-8");
      outgoing.end(JSON.stringify({ status: "ok", service: "code-analysis-mcp" }));
      return;
    }
    if (requestUrl.pathname !== config.server.mcp_path) {
      outgoing.statusCode = 404;
      outgoing.setHeader("content-type", "text/plain; charset=utf-8");
      outgoing.end("Not found");
      return;
    }

    const { request } = await toWebRequest(incoming, outgoing, config);
    const rejected =
      hostHeaderValidationResponse(request, allowedHostnames) ?? originValidationResponse(request, allowedOrigins);
    if (rejected) {
      await sendWebResponse(rejected, outgoing);
      return;
    }
    if (!isAuthorized(request, config)) {
      outgoing.statusCode = 401;
      outgoing.setHeader("www-authenticate", "Bearer");
      outgoing.setHeader("content-type", "text/plain; charset=utf-8");
      outgoing.end("Unauthorized");
      return;
    }
    const response = await mcpHandler.fetch(request);
    await sendWebResponse(response, outgoing);
  } catch (error) {
    if (outgoing.headersSent) {
      outgoing.destroy();
      return;
    }
    const tooLarge = error instanceof Error && error.message === "REQUEST_TOO_LARGE";
    outgoing.statusCode = tooLarge ? 413 : 500;
    outgoing.setHeader("content-type", "text/plain; charset=utf-8");
    outgoing.end(tooLarge ? "Request body too large" : "Internal server error");
    console.error(JSON.stringify({ event: "http_error", error_type: error instanceof Error ? error.name : "unknown" }));
  }
});

httpServer.listen(config.server.port, config.server.host, () => {
  console.error(
    JSON.stringify({
      event: "server_started",
      transport: "streamable_http",
      url: `http://${config.server.host}:${config.server.port}${config.server.mcp_path}`,
      health: `http://${config.server.host}:${config.server.port}${config.server.health_path}`,
    }),
  );
});

async function shutdown(): Promise<void> {
  await mcpHandler.close();
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
}

process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
