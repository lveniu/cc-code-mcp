#!/usr/bin/env node

import { spawn } from "node:child_process";
import { access, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDirectory, "..");

function usage() {
  return `用法:
  npm run svn:checkout -- --all
  npm run svn:checkout -- --project qt_01_trunk
  npm run svn:update:projects -- --all
  npm run svn:update:projects -- --project qt_05_trunk

选项:
  --config <文件>       配置文件，默认 config/projects.yaml
  --project <项目ID>    指定项目，可重复
  --all                 处理全部启用项目
  --jobs <数量>         并行数，默认1，最大4
  --help                显示帮助
`;
}

function parseArguments(args) {
  const action = args.shift();
  if (action === "--help" || action === "-h") {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (action !== "checkout" && action !== "update") throw new Error("第一个参数必须是 checkout 或 update");

  const options = { action, config: "config/projects.yaml", projects: [], all: false, jobs: 1 };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    switch (argument) {
      case "--config":
        if (!value) throw new Error("--config 后必须提供文件路径");
        options.config = value;
        index += 1;
        break;
      case "--project":
        if (!value) throw new Error("--project 后必须提供项目ID");
        options.projects.push(value);
        index += 1;
        break;
      case "--all":
        options.all = true;
        break;
      case "--jobs": {
        const jobs = Number(value);
        if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) throw new Error("--jobs 必须是1到4的整数");
        options.jobs = jobs;
        index += 1;
        break;
      }
      case "--help":
      case "-h":
        process.stdout.write(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${argument}`);
    }
  }
  if (!options.all && options.projects.length === 0) throw new Error("必须提供 --all 或至少一个 --project");
  if (options.all && options.projects.length > 0) throw new Error("--all 不能与 --project 同时使用");
  return options;
}

async function run(executable, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd ?? appRoot,
      shell: false,
      windowsHide: true,
      stdio: [options.stdinText ? "pipe" : "ignore", options.capture ? "pipe" : "inherit", "inherit"],
      env: process.env,
    });
    const chunks = [];
    child.stdout?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    if (options.stdinText) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.stdinText, "utf8");
    }
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(`命令退出码：${code ?? "unknown"}`));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function credentials(project) {
  const username = project.svn.username_env ? process.env[project.svn.username_env] : project.svn.username;
  const password = project.svn.password_env ? process.env[project.svn.password_env] : undefined;
  if (project.svn.username_env && !username) throw new Error(`缺少环境变量：${project.svn.username_env}`);
  if (project.svn.password_env && !password) throw new Error(`缺少环境变量：${project.svn.password_env}`);
  return { username, password };
}

async function checkoutProject(id, project) {
  const root = project.root;
  const expectedUrl = project.svn.expected_url;
  if (!expectedUrl) throw new Error(`${id} 未配置 svn.expected_url`);
  let workingCopyExists = false;
  try {
    await access(path.join(root, ".svn"));
    workingCopyExists = true;
    const actualUrl = (
      await run(project.svn.executable, [...project.svn.prefix_args, "info", "--show-item", "url", root], {
        capture: true,
      })
    ).trim();
    if (actualUrl.replace(/\/+$/u, "") !== expectedUrl.replace(/\/+$/u, "")) {
      throw new Error(`${id} 已存在工作副本，但SVN地址不匹配`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("地址不匹配")) throw error;
  }

  const { username, password } = credentials(project);
  const authArgs = [
    "--non-interactive",
    ...(username ? ["--username", username] : []),
    ...(password ? ["--password-from-stdin", "--no-auth-cache"] : []),
  ];
  if (!workingCopyExists) {
    await mkdir(root, { recursive: true });
    if ((await readdir(root)).length > 0) throw new Error(`${id} 目标目录非空且不是SVN工作副本：${root}`);
    const args = [
      ...project.svn.prefix_args,
      "checkout",
      "--quiet",
      "--depth",
      "empty",
      ...authArgs,
      expectedUrl,
      root,
    ];
    process.stdout.write(`[${id}] 建立稀疏工作副本 ${expectedUrl}\n`);
    await run(project.svn.executable, args, { stdinText: password ? `${password}\n` : undefined });
  } else {
    process.stdout.write(`[${id}] 工作副本URL正确，补齐稀疏路径\n`);
  }

  const allowedFiles = new Set(project.allowed_files);
  for (const updatePath of project.svn.update_paths) {
    const args = [
      ...project.svn.prefix_args,
      "update",
      "--quiet",
      "--parents",
      ...(allowedFiles.has(updatePath) ? [] : ["--set-depth", "infinity"]),
      ...authArgs,
      updatePath,
    ];
    await run(project.svn.executable, args, {
      cwd: root,
      stdinText: password ? `${password}\n` : undefined,
    });
  }
  process.stdout.write(`[${id}] sparse checkout完成，共${project.svn.update_paths.length}个路径\n`);
}

async function updateProject(id, project) {
  const args = [path.join(scriptDirectory, "svn-update.mjs"), "--root", project.root];
  for (const updatePath of project.svn.update_paths) args.push("--path", updatePath);
  if (project.svn.username_env) {
    const username = process.env[project.svn.username_env];
    if (!username) throw new Error(`缺少环境变量：${project.svn.username_env}`);
    args.push("--username", username);
  } else if (project.svn.username) {
    args.push("--username", project.svn.username);
  }
  if (project.svn.password_env) args.push("--password-env", project.svn.password_env);
  if (project.svn.expected_url) args.push("--expected-url", project.svn.expected_url);
  args.push("--svn", project.svn.executable, "--timeout-ms", String(project.svn.timeout_ms));
  for (const prefix of project.svn.prefix_args) args.push("--svn-arg", prefix);
  if (project.svn.conflict_policy === "server_wins") args.push("--server-wins");
  if (!project.svn.ignore_externals) args.push("--include-externals");
  process.stdout.write(`[${id}] 更新 ${project.svn.update_paths.length} 个配置路径\n`);
  await run(process.execPath, args);
}

async function runPool(entries, jobs, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(jobs, entries.length) }, async () => {
    while (cursor < entries.length) {
      const index = cursor;
      cursor += 1;
      const [id, project] = entries[index];
      await worker(id, project);
    }
  });
  await Promise.all(runners);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const { loadConfig } = await import("../dist/src/config.js");
  const config = await loadConfig(path.resolve(appRoot, options.config));
  const configured = Object.entries(config.projects);
  const selected = options.all
    ? configured
    : options.projects.map((id) => {
        const project = config.projects[id];
        if (!project) throw new Error(`项目不存在：${id}`);
        return [id, project];
      });
  const worker = options.action === "checkout" ? checkoutProject : updateProject;
  await runPool(selected, options.jobs, worker);
}

main().catch((error) => {
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
