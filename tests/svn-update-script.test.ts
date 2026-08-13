import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/svn-update.mjs", import.meta.url));
const fakeSvn = fileURLToPath(new URL("./fixtures/fake-svn.mjs", import.meta.url));

async function run(args: string[]) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once("error", reject);
    child.once("close", (code) =>
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }),
    );
  });
}

test("reusable SVN script updates only explicitly specified directories", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-svn-script-"));
  await mkdir(path.join(root, ".svn"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "config", "app"), { recursive: true });

  const result = await run([
    "--root",
    root,
    "--path",
    "src",
    "--path",
    "config/app",
    "--username",
    "svn-reader",
    "--svn",
    process.execPath,
    "--svn-arg",
    fakeSvn,
  ]);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /SVN更新完成/);
  const args = JSON.parse(await readFile(path.join(root, ".svn-update-args.json"), "utf8")) as string[];
  assert.deepEqual(args, [
    "update",
    "--non-interactive",
    "--username",
    "svn-reader",
    "--ignore-externals",
    "src",
    path.join("config", "app"),
  ]);
});

test("reusable SVN script rejects paths outside the working copy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-svn-script-safe-"));
  await mkdir(path.join(root, ".svn"));
  const result = await run(["--root", root, "--path", "../outside"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /不能指向工作副本外部|必须是工作副本内/);
});

test("reusable SVN script applies server-wins cleanup before update", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-svn-server-wins-"));
  await mkdir(path.join(root, ".svn"));
  await mkdir(path.join(root, "src"));
  const result = await run([
    "--root",
    root,
    "--path",
    "src",
    "--server-wins",
    "--svn",
    process.execPath,
    "--svn-arg",
    fakeSvn,
  ]);

  assert.equal(result.code, 0, result.stderr);
  const commands = (await readFile(path.join(root, ".svn-command-log.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(commands.map((args) => args[0]), ["revert", "cleanup", "update", "status"]);
});

test("server-wins cleanup excludes configured file targets", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-svn-server-wins-file-"));
  await mkdir(path.join(root, ".svn"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "CLAUDE.md"), "test\n", "utf8");
  const result = await run([
    "--root",
    root,
    "--path",
    "src",
    "--path",
    "CLAUDE.md",
    "--server-wins",
    "--svn",
    process.execPath,
    "--svn-arg",
    fakeSvn,
  ]);

  assert.equal(result.code, 0, result.stderr);
  const commands = (await readFile(path.join(root, ".svn-command-log.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as string[]);
  const cleanup = commands.find((args) => args[0] === "cleanup");
  assert.deepEqual(cleanup, ["cleanup", "--remove-unversioned", "--remove-ignored", "src"]);
});
