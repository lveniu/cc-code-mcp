import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { AppConfig } from "../src/config.js";

export function createTestConfig(root: string, overrides: Partial<AppConfig["defaults"]> = {}): AppConfig {
  return {
    server: {
      host: "127.0.0.1",
      port: 3100,
      mcp_path: "/mcp",
      health_path: "/healthz",
      allowed_origins: [],
    },
    defaults: {
      timeout_ms: 2_000,
      hard_timeout_ms: 5_000,
      max_concurrency: 2,
      max_output_bytes: 128 * 1024,
      max_question_chars: 16_000,
      max_request_bytes: 1024 * 1024,
      ...overrides,
    },
    claude: { executable: process.execPath, prefix_args: [] },
    projects: {
      test_project: {
        name: "Test project",
        code: "test",
        root,
        agent: "test-agent",
        skill: "test-skill",
        allowed_dirs: [".claude", "src"],
        allowed_files: ["AGENTS.md"],
        exclude_dirs: [".svn", "generated/cache"],
        svn: {
          update_before_analysis: false,
          executable: "svn",
          prefix_args: [],
          update_paths: [],
          conflict_policy: "fail",
          ignore_externals: true,
          timeout_ms: 1_000,
        },
        enabled: true,
        timeout_ms: overrides.timeout_ms ?? 2_000,
        max_concurrency: 1,
      },
    },
  };
}

export async function createTestProject(root: string): Promise<void> {
  await mkdir(path.join(root, ".svn"), { recursive: true });
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
  await mkdir(path.join(root, ".claude", "skills", "test-skill"), { recursive: true });
  await writeFile(path.join(root, "MODULE.md"), "# Test modules\n", "utf8");
  await writeFile(
    path.join(root, ".claude", "agents", "test-agent.md"),
    "---\nname: test-agent\n---\nTest agent\n",
    "utf8",
  );
  await writeFile(
    path.join(root, ".claude", "skills", "test-skill", "SKILL.md"),
    "---\nname: test-skill\n---\nTest skill\n",
    "utf8",
  );
}
