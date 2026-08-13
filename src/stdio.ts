import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { bootstrap, parseConfigPath } from "./bootstrap.js";

const configPath = parseConfigPath(process.argv.slice(2));
const { serverFactory } = await bootstrap(configPath);

serveStdio(serverFactory, {
  legacy: "serve",
  onerror: (error) => console.error(JSON.stringify({ event: "stdio_error", error_type: error.name })),
});
console.error(JSON.stringify({ event: "server_started", transport: "stdio" }));
