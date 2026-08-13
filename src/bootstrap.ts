import path from "node:path";

import { loadConfig, type AppConfig } from "./config.js";
import { ClaudeRunner, createClaudeRunnerOptions } from "./claude-runner.js";
import { ProjectRegistry } from "./project-registry.js";
import { createCodeMcpServer, type ServerDependencies } from "./server.js";
import { SvnUpdater } from "./svn-updater.js";

export interface BootstrapResult {
  config: AppConfig;
  dependencies: ServerDependencies;
  serverFactory: () => ReturnType<typeof createCodeMcpServer>;
}

export function parseConfigPath(arguments_: string[]): string {
  const index = arguments_.indexOf("--config");
  if (index === -1) return path.resolve("config", "projects.yaml");
  const value = arguments_[index + 1];
  if (!value) throw new Error("--config 后必须提供配置文件路径");
  return path.resolve(value);
}

export async function bootstrap(configPath: string): Promise<BootstrapResult> {
  const config = await loadConfig(configPath);
  const registry = await ProjectRegistry.create(config);
  const runner = new ClaudeRunner({ ...createClaudeRunnerOptions(config), projectUpdater: new SvnUpdater() });
  const dependencies = { config, registry, runner };
  return {
    config,
    dependencies,
    serverFactory: () => createCodeMcpServer(dependencies),
  };
}
