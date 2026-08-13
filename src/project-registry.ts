import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { AppConfig, ProjectDefinition } from "./config.js";
import { BusinessError } from "./errors.js";

export interface RegisteredProject {
  id: string;
  name: string;
  code: string;
  root: string;
  realRoot: string | null;
  agent: string;
  skill: string;
  allowedDirs: string[];
  allowedFiles: string[];
  excludeDirs: string[];
  svn: {
    updateBeforeAnalysis: boolean;
    executable: string;
    prefixArgs: string[];
    username?: string;
    usernameEnv?: string;
    passwordEnv?: string;
    expectedUrl?: string;
    updatePaths: string[];
    conflictPolicy: "fail" | "server_wins";
    ignoreExternals: boolean;
    timeoutMs: number;
  };
  enabled: boolean;
  timeoutMs: number;
  maxConcurrency: number;
}

export interface ProjectInspection {
  project: RegisteredProject;
  accessible: boolean;
  moduleFile: boolean;
  agentFile: boolean;
  skillFile: boolean;
  svnWorkingCopy: boolean;
  warnings: string[];
}

function normalizeForComparison(value: string): string {
  const normalized = path.normalize(path.resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export class ProjectRegistry {
  private constructor(private readonly projects: RegisteredProject[]) {}

  static async create(config: AppConfig): Promise<ProjectRegistry> {
    const projects: RegisteredProject[] = [];
    const seenRoots = new Set<string>();

    for (const [id, definition] of Object.entries(config.projects)) {
      const root = path.normalize(path.resolve(definition.root));
      const comparisonRoot = normalizeForComparison(root);
      if (seenRoots.has(comparisonRoot)) {
        throw new Error(`项目配置存在重复根目录：${root}`);
      }
      seenRoots.add(comparisonRoot);

      let resolvedRoot: string | null = null;
      try {
        const rootStat = await stat(root);
        if (rootStat.isDirectory()) {
          resolvedRoot = await realpath(root);
        }
      } catch {
        // Missing projects stay registered so inspect_repository can report them.
      }

      projects.push({
        id,
        name: definition.name,
        code: definition.code,
        root,
        realRoot: resolvedRoot,
        agent: definition.agent,
        skill: definition.skill,
        allowedDirs: [...definition.allowed_dirs],
        allowedFiles: [...definition.allowed_files],
        excludeDirs: [...definition.exclude_dirs],
        svn: {
          updateBeforeAnalysis: definition.svn.update_before_analysis,
          executable: definition.svn.executable,
          prefixArgs: [...definition.svn.prefix_args],
          ...(definition.svn.username ? { username: definition.svn.username } : {}),
          ...(definition.svn.username_env ? { usernameEnv: definition.svn.username_env } : {}),
          ...(definition.svn.password_env ? { passwordEnv: definition.svn.password_env } : {}),
          ...(definition.svn.expected_url ? { expectedUrl: definition.svn.expected_url } : {}),
          updatePaths: [...definition.svn.update_paths],
          conflictPolicy: definition.svn.conflict_policy,
          ignoreExternals: definition.svn.ignore_externals,
          timeoutMs: definition.svn.timeout_ms,
        },
        enabled: definition.enabled,
        timeoutMs: definition.timeout_ms ?? config.defaults.timeout_ms,
        maxConcurrency: definition.max_concurrency ?? config.defaults.max_concurrency,
      });
    }

    return new ProjectRegistry(projects);
  }

  listEnabled(): RegisteredProject[] {
    return this.projects.filter((project) => project.enabled).map((project) => ({ ...project }));
  }

  async resolve(repoPath: string): Promise<RegisteredProject> {
    if (!path.isAbsolute(repoPath)) {
      throw new BusinessError(
        "INVALID_ARGUMENT",
        "repo_path 必须是绝对路径。",
        "请使用项目注册表中配置的完整根目录。",
      );
    }

    const comparisonInput = normalizeForComparison(repoPath);
    const configured = this.projects.find(
      (project) => project.enabled && normalizeForComparison(project.root) === comparisonInput,
    );
    if (!configured) {
      throw new BusinessError(
        "REPOSITORY_NOT_ALLOWED",
        "该项目目录未注册或未启用。",
        "请先调用 list_projects 获取允许访问的项目根目录。",
      );
    }

    let inputRealPath: string;
    try {
      const inputStat = await stat(configured.root);
      if (!inputStat.isDirectory()) throw new Error("not a directory");
      inputRealPath = await realpath(configured.root);
    } catch (error) {
      throw new BusinessError(
        "REPOSITORY_NOT_FOUND",
        `项目目录不存在或不可访问：${configured.root}`,
        "请确认项目已经挂载，并且 MCP 服务账号具有只读权限。",
        { cause: error },
      );
    }

    if (configured.realRoot && normalizeForComparison(inputRealPath) !== normalizeForComparison(configured.realRoot)) {
      throw new BusinessError(
        "REPOSITORY_NOT_ALLOWED",
        "项目目录的真实路径已经发生变化。",
        "请检查符号链接或连接点，并重启 MCP 服务重新加载配置。",
      );
    }

    return { ...configured, realRoot: inputRealPath };
  }

  async inspect(repoPath: string): Promise<ProjectInspection> {
    const project = await this.resolve(repoPath);
    const root = project.realRoot ?? project.root;
    const moduleFile = await fileExists(path.join(root, "MODULE.md"));
    const agentFile = await fileExists(path.join(root, ".claude", "agents", `${project.agent}.md`));
    const skillFile = await fileExists(path.join(root, ".claude", "skills", project.skill, "SKILL.md"));
    const svnWorkingCopy = await fileExists(path.join(root, ".svn"));
    const warnings: string[] = [];
    if (!moduleFile) warnings.push("项目根目录不存在 MODULE.md；Claude Code是否需要它由项目SKILL决定。");
    if (!agentFile) warnings.push(`找不到配置的Agent：.claude/agents/${project.agent}.md`);
    if (!skillFile) warnings.push(`找不到配置的SKILL：.claude/skills/${project.skill}/SKILL.md`);
    if (project.svn.updateBeforeAnalysis && !svnWorkingCopy) {
      warnings.push("已启用分析前SVN更新，但项目根目录不是SVN工作副本。");
    }

    return {
      project,
      accessible: true,
      moduleFile,
      agentFile,
      skillFile,
      svnWorkingCopy,
      warnings,
    };
  }

  async assertAnalysisReady(project: RegisteredProject): Promise<void> {
    const root = project.realRoot ?? project.root;
    const agentPath = path.join(root, ".claude", "agents", `${project.agent}.md`);
    if (!(await fileExists(agentPath))) {
      throw new BusinessError(
        "AGENT_NOT_FOUND",
        `项目配置的Agent不存在：.claude/agents/${project.agent}.md`,
        "请在项目中提供该Agent，或修正MCP项目注册表中的agent配置。",
      );
    }
    const skillPath = path.join(root, ".claude", "skills", project.skill, "SKILL.md");
    if (!(await fileExists(skillPath))) {
      throw new BusinessError(
        "SKILL_NOT_FOUND",
        `项目配置的SKILL不存在：.claude/skills/${project.skill}/SKILL.md`,
        "请在项目中提供该SKILL，或修正MCP项目注册表中的skill配置。",
      );
    }
  }
}

export function mergeProjectDefinition(
  defaults: Pick<AppConfig["defaults"], "timeout_ms" | "max_concurrency">,
  id: string,
  definition: ProjectDefinition,
): RegisteredProject {
  return {
    id,
    name: definition.name,
    code: definition.code,
    root: path.normalize(path.resolve(definition.root)),
    realRoot: null,
    agent: definition.agent,
    skill: definition.skill,
    allowedDirs: [...definition.allowed_dirs],
    allowedFiles: [...definition.allowed_files],
    excludeDirs: [...definition.exclude_dirs],
    svn: {
      updateBeforeAnalysis: definition.svn.update_before_analysis,
      executable: definition.svn.executable,
      prefixArgs: [...definition.svn.prefix_args],
      ...(definition.svn.username ? { username: definition.svn.username } : {}),
      ...(definition.svn.username_env ? { usernameEnv: definition.svn.username_env } : {}),
      ...(definition.svn.password_env ? { passwordEnv: definition.svn.password_env } : {}),
      ...(definition.svn.expected_url ? { expectedUrl: definition.svn.expected_url } : {}),
      updatePaths: [...definition.svn.update_paths],
      conflictPolicy: definition.svn.conflict_policy,
      ignoreExternals: definition.svn.ignore_externals,
      timeoutMs: definition.svn.timeout_ms,
    },
    enabled: definition.enabled,
    timeoutMs: definition.timeout_ms ?? defaults.timeout_ms,
    maxConcurrency: definition.max_concurrency ?? defaults.max_concurrency,
  };
}
