let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

if (prompt.includes("SLOW_TEST")) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

if (prompt.includes("UPSTREAM_BUSY_TEST")) {
  process.stdout.write(
    "API Error: 529 [1305][该模型当前访问量过大，请您稍后再试][trace-id]. This is a server-side issue.\n",
  );
  process.exit(1);
}

if (prompt.includes("GENERIC_FAILURE_TEST")) {
  process.stderr.write("internal failure at C:/secret/path token=should-not-leak\n");
  process.exit(1);
}

if (prompt.includes("LARGE_TEST")) {
  process.stdout.write("x".repeat(64 * 1024));
} else {
  process.stdout.write(`# Fake analysis report\n\nArgs: ${JSON.stringify(process.argv.slice(2))}\n\n${prompt}`);
}
