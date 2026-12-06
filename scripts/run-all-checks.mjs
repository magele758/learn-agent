import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skipped = new Set(["src/reading/deploy-smoke.check.ts"]);

async function collectChecks(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectChecks(full, out);
    } else if (/\.check\.(?:ts|js|mjs)$/.test(entry.name)) {
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (!skipped.has(rel)) out.push(rel);
    }
  }
  return out;
}

const checks = [
  "src/cli/check.ts",
  ...(await collectChecks(path.join(root, "scripts"))).sort(),
  ...(await collectChecks(path.join(root, "src"))).sort(),
];

let failed = 0;
for (const rel of checks) {
  const args = rel.endsWith(".ts") ? ["--experimental-strip-types", rel] : [rel];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`FAILED: ${rel}`);
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`${failed}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`All ${checks.length} checks passed.`);
