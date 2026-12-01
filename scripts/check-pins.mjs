// Fails if any dependency in the workspace is not pinned to an exact version.
// Allowed specifiers: exact semver, "catalog:" (resolved in pnpm-workspace.yaml), "workspace:*".
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const exact = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const problems = [];

const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
const catalog = workspace.split(/^catalog:\s*$/m)[1] ?? "";
for (const line of catalog.split("\n")) {
  const m = line.match(/^\s+"?([^":]+(?::[^":]+)?)"?:\s*(\S+)\s*$/);
  if (m && !exact.test(m[2])) problems.push(`pnpm-workspace.yaml catalog: ${m[1]} -> ${m[2]}`);
}

const dirs = ["."];
for (const group of ["apps", "packages", "packages/modules"]) {
  const dir = join(root, group);
  if (existsSync(dir)) for (const d of readdirSync(dir)) dirs.push(join(group, d));
}
dirs.push("infra");

for (const dir of dirs) {
  const file = join(root, dir, "package.json");
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (spec === "catalog:" || spec === "workspace:*" || exact.test(spec)) continue;
      problems.push(`${dir}/package.json ${field}: ${name} -> ${spec}`);
    }
  }
}

if (problems.length > 0) {
  console.error("Unpinned dependencies:\n" + problems.map((p) => "  " + p).join("\n"));
  process.exit(1);
}
console.log(`All dependencies pinned (${dirs.length} package.json files checked).`);
