import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
await appendFile(path.join(process.cwd(), ".svn-command-log.jsonl"), `${JSON.stringify(args)}\n`, "utf8");
if (args.includes("update")) {
  await writeFile(path.join(process.cwd(), ".svn-update-args.json"), JSON.stringify(args), "utf8");
}

if (args.includes("status") && args.includes("REPORT_CONFLICT")) {
  process.stdout.write("C       conflicted-file.erl\n");
}

if (args.includes("update") && args.includes("FAIL_UPDATE")) {
  process.stderr.write("svn: E155007: 'CLAUDE.md' is not a working copy directory\n");
  process.exitCode = 1;
}
