#!/usr/bin/env node

import { spawn } from "node:child_process";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

function usage() {
  return `用法:
  node scripts/svn-update.mjs --root <SVN工作副本路径> --path <相对目录> [--path <相对目录> ...] [选项]

选项:
  --username <账号>       可选SVN账号；未配置password-env时使用认证缓存
  --password-env <变量>   从环境变量读取密码并通过stdin交给SVN，不写入命令参数
  --expected-url <地址>   可选；更新前核对工作副本SVN地址
  --svn <可执行文件>      SVN可执行文件，默认 svn
  --svn-arg <参数>        SVN包装器前置参数，可重复
  --timeout-ms <毫秒>     单条SVN命令超时，默认120000
  --server-wins           更新前清除指定路径内的本地修改、未版本化项和忽略项
  --include-externals     更新externals；默认使用--ignore-externals
  --help                  显示帮助

示例:
  node scripts/svn-update.mjs --root code_src/qt-05-trunk --path src --path config/app --username svn-reader
  node scripts/svn-update.mjs --root code_src/qt-07-trunk --path src --path include --password-env SVN_PASSWORD
`;
}

function takeValue(args, index, option) {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} 后必须提供值`);
  return value;
}

function parseArguments(args) {
  const options = {
    root: "",
    paths: [],
    username: undefined,
    passwordEnv: undefined,
    expectedUrl: undefined,
    svnExecutable: "svn",
    svnPrefixArgs: [],
    timeoutMs: 120_000,
    serverWins: false,
    ignoreExternals: true,
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    switch (argument) {
      case "--root":
        options.root = takeValue(args, index, argument);
        index += 1;
        break;
      case "--path":
        options.paths.push(takeValue(args, index, argument));
        index += 1;
        break;
      case "--username":
        options.username = takeValue(args, index, argument);
        index += 1;
        break;
      case "--expected-url":
        options.expectedUrl = takeValue(args, index, argument);
        index += 1;
        break;
      case "--password-env":
        options.passwordEnv = takeValue(args, index, argument);
        index += 1;
        break;
      case "--svn":
        options.svnExecutable = takeValue(args, index, argument);
        index += 1;
        break;
      case "--svn-arg":
        options.svnPrefixArgs.push(takeValue(args, index, argument));
        index += 1;
        break;
      case "--timeout-ms": {
        const value = Number(takeValue(args, index, argument));
        if (!Number.isSafeInteger(value) || value <= 0) throw new Error("--timeout-ms 必须是正整数");
        options.timeoutMs = value;
        index += 1;
        break;
      }
      case "--include-externals":
        options.ignoreExternals = false;
        break;
      case "--server-wins":
        options.serverWins = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${argument}`);
    }
  }

  if (!options.root) throw new Error("必须提供 --root");
  if (options.paths.length === 0) throw new Error("至少提供一个 --path；脚本不会默认更新整个工作副本");
  return options;
}

function normalizeTargets(root, targets) {
  const normalizedRoot = path.resolve(process.cwd(), root);
  const seen = new Set();
  const normalizedTargets = [];

  for (const input of targets) {
    const portable = input.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/$/u, "");
    if (!portable || portable === "." || portable === ".." || portable.startsWith("../") || path.isAbsolute(portable)) {
      throw new Error(`--path 必须是工作副本内的相对目录：${input}`);
    }
    if (portable.startsWith("-") || /[\u0000-\u001F\u007F]/u.test(portable)) {
      throw new Error(`--path 包含不允许的字符：${input}`);
    }
    const resolved = path.resolve(normalizedRoot, portable);
    const relative = path.relative(normalizedRoot, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`--path 不能指向工作副本外部或根目录：${input}`);
    }
    const key = process.platform === "win32" ? relative.toLowerCase() : relative;
    if (!seen.has(key)) {
      seen.add(key);
      normalizedTargets.push(relative);
    }
  }
  return { normalizedRoot, normalizedTargets };
}

async function findCleanupTargets(root, targets) {
  const seen = new Set();
  const directories = [];
  for (const target of targets) {
    try {
      const targetStat = await stat(path.join(root, target));
      if (!targetStat.isDirectory()) continue;
      const key = process.platform === "win32" ? target.toLowerCase() : target;
      if (!seen.has(key)) {
        seen.add(key);
        directories.push(target);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return directories;
}

async function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    await new Promise((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", resolve);
      killer.once("close", resolve);
    });
    return;
  }
  child.kill("SIGTERM");
}

async function runCommand(options, commandArgs, captureOutput) {
  return await new Promise((resolve, reject) => {
    const password = options.passwordEnv ? process.env[options.passwordEnv] : undefined;
    if (options.passwordEnv && !password) {
      reject(new Error(`缺少密码环境变量：${options.passwordEnv}`));
      return;
    }
    const child = spawn(options.svnExecutable, [...options.svnPrefixArgs, ...commandArgs], {
      cwd: options.root,
      shell: false,
      windowsHide: true,
      stdio: captureOutput
        ? [password ? "pipe" : "ignore", "pipe", "inherit"]
        : [password ? "pipe" : "inherit", "inherit", "inherit"],
    });
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => void terminate(child), options.timeoutMs);

    child.stdout?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    if (password) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(`${password}\n`, "utf8");
    }
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动SVN客户端：${error.message}`));
    });
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitCode !== 0) {
        reject(new Error(`SVN命令失败，退出码：${exitCode ?? "unknown"}`));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  const { normalizedRoot, normalizedTargets } = normalizeTargets(parsed.root, parsed.paths);
  const rootStat = await stat(normalizedRoot);
  if (!rootStat.isDirectory()) throw new Error(`工作副本根路径不是目录：${normalizedRoot}`);
  await access(path.join(normalizedRoot, ".svn"));

  const options = { ...parsed, root: normalizedRoot };
  const commonArgs = [
    "--non-interactive",
    ...(options.username ? ["--username", options.username] : []),
    ...(options.passwordEnv ? ["--password-from-stdin", "--no-auth-cache"] : []),
    ...(options.ignoreExternals ? ["--ignore-externals"] : []),
  ];

  if (options.expectedUrl) {
    const actualUrl = (await runCommand(options, ["info", "--show-item", "url", "."], true)).trim();
    const normalizeUrl = (value) => value.replace(/\/+$/u, "");
    if (normalizeUrl(actualUrl) !== normalizeUrl(options.expectedUrl)) {
      throw new Error("SVN工作副本地址与--expected-url不一致，已停止更新");
    }
  }

  if (options.serverWins) {
    await runCommand(options, ["revert", "--recursive", "--remove-added", ...normalizedTargets], false);
    const cleanupTargets = await findCleanupTargets(normalizedRoot, normalizedTargets);
    if (cleanupTargets.length > 0) {
      await runCommand(
        options,
        ["cleanup", "--remove-unversioned", "--remove-ignored", ...cleanupTargets],
        false,
      );
    }
  }

  await runCommand(options, ["update", ...commonArgs, ...normalizedTargets], false);
  const status = await runCommand(
    options,
    ["status", "--quiet", ...(options.ignoreExternals ? ["--ignore-externals"] : []), ...normalizedTargets],
    true,
  );
  const conflicts = status
    .split(/\r?\n/u)
    .filter((line) => line[0] === "C" || line[1] === "C" || line[6] === "C");
  if (conflicts.length > 0) throw new Error(`SVN更新后检测到 ${conflicts.length} 个冲突，请先人工处理`);

  process.stdout.write(`SVN更新完成：${normalizedTargets.join(", ")}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`错误：${message}\n`);
  process.exitCode = 1;
});
