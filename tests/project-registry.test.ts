import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BusinessError } from "../src/errors.js";
import { ProjectRegistry } from "../src/project-registry.js";
import { createTestConfig, createTestProject } from "./helpers.js";

test("registry resolves only an exact registered project root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-project-"));
  await createTestProject(root);
  const registry = await ProjectRegistry.create(createTestConfig(root));

  const project = await registry.resolve(root);
  assert.equal(project.id, "test_project");

  await assert.rejects(
    registry.resolve(path.join(root, "src")),
    (error: unknown) => error instanceof BusinessError && error.code === "REPOSITORY_NOT_ALLOWED",
  );
});

test("inspection reports project-owned MODULE, Agent and SKILL files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-mcp-inspect-"));
  await createTestProject(root);
  const registry = await ProjectRegistry.create(createTestConfig(root));

  const inspection = await registry.inspect(root);
  assert.equal(inspection.accessible, true);
  assert.equal(inspection.moduleFile, true);
  assert.equal(inspection.agentFile, true);
  assert.equal(inspection.skillFile, true);
  assert.equal(inspection.svnWorkingCopy, true);
  assert.deepEqual(inspection.warnings, []);
});

test("registry keeps separate account, code, path and filters for multiple projects", async () => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "code-mcp-first-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "code-mcp-second-"));
  await createTestProject(firstRoot);
  await createTestProject(secondRoot);
  const config = createTestConfig(firstRoot);
  const first = config.projects.test_project;
  if (!first) throw new Error("missing test project");
  config.projects.second_project = {
    ...first,
    name: "Second project",
    code: "second",
    root: secondRoot,
    allowed_dirs: ["src", "config/app"],
    allowed_files: ["AGENTS.md"],
    exclude_dirs: ["vendor", "generated"],
    svn: { ...first.svn, username: "second-reader" },
  };

  const registry = await ProjectRegistry.create(config);
  const projects = registry.listEnabled();
  assert.equal(projects.length, 2);
  assert.equal(projects[1]?.code, "second");
  assert.equal(projects[1]?.svn.username, "second-reader");
  assert.deepEqual(projects[1]?.svn.updatePaths, []);
  assert.deepEqual(projects[1]?.allowedDirs, ["src", "config/app"]);
  assert.deepEqual(projects[1]?.allowedFiles, ["AGENTS.md"]);
  assert.deepEqual(projects[1]?.excludeDirs, ["vendor", "generated"]);
  assert.equal(projects[1]?.root, path.normalize(secondRoot));
});
