// Lists local imports that point at files git isn't tracking (so Render won't get them).
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const tracked = new Set(execSync("git ls-files", { encoding: "utf8" }).split("\n").filter(Boolean));
const missing = new Set();
for (const f of tracked) {
  if (!/\.(m?js)$/.test(f) || f.startsWith("node_modules/")) continue;
  // drop comments so example imports in docs don't count
  const src = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
    if (!tracked.has(target))
      missing.add(`${target}${fs.existsSync(target) ? "   ← on your Mac but not committed" : "   ← missing everywhere"}   (imported by ${f})`);
  }
}
if (!missing.size) console.log("✓ every imported file is in git");
else { console.log("✗ not in git — Render won't have these:"); for (const x of missing) console.log("  " + x); }
