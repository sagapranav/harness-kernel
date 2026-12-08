// Run with:
//   npm run examples
//
// Not an example: runs every compiled example that needs no network and no
// API key, each in its own process, and fails if one exits with an error or
// prints nothing. `npm run check` and CI run it, so an example cannot rot.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Examples that call a provider. They are compiled, not run. */
const NEEDS_NETWORK = new Set(["openrouter-streaming.js"]);

const self = fileURLToPath(import.meta.url);
const directory = dirname(self);
const examples = (await readdir(directory))
  .filter((name) => name.endsWith(".js"))
  .filter((name) => name !== basename(self) && !NEEDS_NETWORK.has(name))
  .sort();

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(file: string, cwd: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(directory, file)], {
      // Examples that write a file write it here, not into the repository.
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const scratch = await mkdtemp(join(tmpdir(), "harness-examples-"));
const failed: string[] = [];
try {
  for (const file of examples) {
    const result = await run(file, scratch);
    const ok = result.code === 0 && result.stdout.trim().length > 0;
    console.log(`${ok ? "ok    " : "FAILED"} ${file}`);
    if (ok) continue;
    failed.push(file);
    console.log(
      result.code === 0
        ? "  exited cleanly but printed nothing"
        : `  exit code ${result.code}`,
    );
    for (const line of `${result.stdout}${result.stderr}`
      .trimEnd()
      .split("\n")) {
      console.log(`  ${line}`);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
for (const file of NEEDS_NETWORK) console.log(`skip   ${file} (needs a key)`);
if (examples.length === 0) {
  console.log("no compiled examples found; run `npm run build` first");
  process.exit(1);
}
if (failed.length > 0) {
  console.log(`${failed.length} of ${examples.length} examples failed`);
  process.exit(1);
}
console.log(`${examples.length} examples ran`);
