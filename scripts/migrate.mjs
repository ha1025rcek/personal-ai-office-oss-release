#!/usr/bin/env node
// Migration CLI. Keep test storage separate and require an explicit remote target.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { migrate } from "./migrations.mjs";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const persist = args.find(a => a.startsWith("--persist-to="));
const database = args.find(a => a.startsWith("--db="))?.slice(5);
if (remote === args.includes("--local") ||
    args.some(a => !/^(--local|--remote|--db=[\w-]+|--persist-to=.+)$/.test(a)) ||
    (remote && (persist || database !== "personal-ai-office")) ||
    (!remote && database && database !== "duet-room")) {
  throw new Error("Choose --local [--persist-to=dir] or --remote --db=personal-ai-office");
}
const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
const root = join(import.meta.dirname, "..");
const wrangler = join(root, "node_modules/.bin/wrangler");
function sql(statement) {
  const out = execFileSync(wrangler, [
    "d1", "execute", database ?? "duet-room",
    remote ? "--remote" : "--local",
    "--config", remote ? "wrangler.deploy.jsonc" : "wrangler.test.jsonc",
    ...(persist ? [persist] : []),
    "--json", `--command=${statement}`,
  ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
  const parsed = JSON.parse(out);
  if (!Array.isArray(parsed) || !parsed.length || parsed.some(r => !r.success)) {
    throw new Error("Missing or failed D1 response");
  }
  return parsed[0].results;
}
const applied = migrate(sql);
console.log("Applied migrations:", applied.join(", ") || "none");
