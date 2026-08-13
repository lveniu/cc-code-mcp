import { readFile } from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import * as z from "zod/v4";

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "只能包含字母、数字、下划线和连字符");

const positiveInteger = z.number().int().positive();

const relativeProjectPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .transform((value) => value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""))
  .refine(
    (value) =>
      value.length > 0 &&
      value !== "." &&
      value !== ".." &&
      !value.startsWith("/") &&
      !value.startsWith("../") &&
      !value.includes("/../") &&
      !/[\u0000-\u001F\u007F]/u.test(value) &&
      !/^[A-Za-z]:/.test(value),
    "必须是项目根目录下的相对目录，不能包含父目录跳转",
  );

const svnSchema = z
  .object({
    update_before_analysis: z.boolean().default(false),
    executable: z.string().min(1).default("svn"),
    prefix_args: z.array(z.string()).default([]),
    username: z.string().trim().min(1).max(256).optional(),
    username_env: z.string().trim().min(1).max(256).optional(),
    password_env: z.string().trim().min(1).max(256).optional(),
    expected_url: z.string().url().optional(),
    update_paths: z.array(relativeProjectPathSchema).max(256).default([]),
    conflict_policy: z.enum(["fail", "server_wins"]).default("fail"),
    ignore_externals: z.boolean().default(true),
    timeout_ms: positiveInteger.default(120_000),
  })
  .default({
    update_before_analysis: false,
    executable: "svn",
    prefix_args: [],
    update_paths: [],
    conflict_policy: "fail",
    ignore_externals: true,
    timeout_ms: 120_000,
  });

const configSchema = z
  .object({
    server: z
      .object({
        host: z.string().min(1).default("127.0.0.1"),
        port: z.number().int().min(1).max(65_535).default(3100),
        mcp_path: z.string().startsWith("/").default("/mcp"),
        health_path: z.string().startsWith("/").default("/healthz"),
        auth_token_env: z.string().min(1).optional(),
        allowed_origins: z.array(z.string().url()).default([]),
      })
      .default({
        host: "127.0.0.1",
        port: 3100,
        mcp_path: "/mcp",
        health_path: "/healthz",
        allowed_origins: [],
      }),
    defaults: z
      .object({
        timeout_ms: positiveInteger.default(300_000),
        hard_timeout_ms: positiveInteger.default(900_000),
        max_concurrency: positiveInteger.default(4),
        max_output_bytes: positiveInteger.default(2 * 1024 * 1024),
        max_question_chars: positiveInteger.default(16_000),
        max_request_bytes: positiveInteger.default(1024 * 1024),
      })
      .default({
        timeout_ms: 300_000,
        hard_timeout_ms: 900_000,
        max_concurrency: 4,
        max_output_bytes: 2 * 1024 * 1024,
        max_question_chars: 16_000,
        max_request_bytes: 1024 * 1024,
      }),
    claude: z
      .object({
        executable: z.string().min(1).default("auto"),
        prefix_args: z.array(z.string()).default([]),
      })
      .default({ executable: "auto", prefix_args: [] }),
    projects: z.record(
      identifierSchema,
      z
        .object({
          name: z.string().min(1).max(200),
          code: identifierSchema,
          root: z.string().min(1),
          agent: identifierSchema,
          skill: identifierSchema,
          allowed_dirs: z.array(relativeProjectPathSchema).max(256).default([]),
          allowed_files: z.array(relativeProjectPathSchema).max(256).default([]),
          exclude_dirs: z.array(relativeProjectPathSchema).max(256).default([]),
          svn: svnSchema,
          enabled: z.boolean().default(true),
          timeout_ms: positiveInteger.optional(),
          max_concurrency: positiveInteger.optional(),
        })
        .superRefine((project, context) => {
          for (const field of ["allowed_dirs", "allowed_files", "exclude_dirs"] as const) {
            const seen = new Set<string>();
            for (const [index, entry] of project[field].entries()) {
              const key = process.platform === "win32" ? entry.toLowerCase() : entry;
              if (seen.has(key)) {
                context.addIssue({
                  code: "custom",
                  path: [field, index],
                  message: `路径重复：${entry}`,
                });
              }
              seen.add(key);
            }
          }
          if (project.svn.username && project.svn.username_env) {
            context.addIssue({
              code: "custom",
              path: ["svn", "username_env"],
              message: "svn.username和svn.username_env不能同时配置",
            });
          }
          if (project.svn.update_before_analysis && project.svn.update_paths.length === 0) {
            context.addIssue({
              code: "custom",
              path: ["svn", "update_paths"],
              message: "启用分析前SVN更新时，必须显式配置至少一个update_paths",
            });
          }
          for (const [index, updatePath] of project.svn.update_paths.entries()) {
            const normalizedUpdate = process.platform === "win32" ? updatePath.toLowerCase() : updatePath;
            const excluded = project.exclude_dirs.find((excludePath) => {
              const normalizedExclude = process.platform === "win32" ? excludePath.toLowerCase() : excludePath;
              return normalizedUpdate === normalizedExclude || normalizedUpdate.startsWith(`${normalizedExclude}/`);
            });
            if (excluded) {
              context.addIssue({
                code: "custom",
                path: ["svn", "update_paths", index],
                message: `SVN更新路径不能位于排除目录中：${excluded}`,
              });
            }
          }
        }),
    ),
  })
  .superRefine((config, context) => {
    if (config.defaults.timeout_ms > config.defaults.hard_timeout_ms) {
      context.addIssue({
        code: "custom",
        path: ["defaults", "timeout_ms"],
        message: "timeout_ms 不能大于 hard_timeout_ms",
      });
    }
    for (const [projectId, project] of Object.entries(config.projects)) {
      if (project.timeout_ms && project.timeout_ms > config.defaults.hard_timeout_ms) {
        context.addIssue({
          code: "custom",
          path: ["projects", projectId, "timeout_ms"],
          message: "项目超时不能大于 hard_timeout_ms",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof configSchema>;
export type ProjectDefinition = AppConfig["projects"][string];

export async function loadConfig(configPath: string): Promise<AppConfig> {
  const absolutePath = path.resolve(configPath);
  const source = await readFile(absolutePath, "utf8");
  const parsed = YAML.parse(source, { merge: true }) as unknown;
  const result = configSchema.safeParse(parsed);
  if (!result.success) {
    const details = z.prettifyError(result.error);
    throw new Error(`配置文件无效：${absolutePath}\n${details}`);
  }
  const configDirectory = path.dirname(absolutePath);
  for (const project of Object.values(result.data.projects)) {
    if (!path.isAbsolute(project.root)) project.root = path.resolve(configDirectory, project.root);
  }
  return result.data;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function validateHttpSecurity(config: AppConfig): void {
  if (!isLoopbackHost(config.server.host) && !config.server.auth_token_env) {
    throw new Error("监听非回环地址时必须配置 server.auth_token_env，并通过环境变量提供 Bearer Token。");
  }
  if (config.server.auth_token_env && !process.env[config.server.auth_token_env]) {
    throw new Error(`缺少认证环境变量：${config.server.auth_token_env}`);
  }
}
