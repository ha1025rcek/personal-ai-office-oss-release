#!/usr/bin/env node
// Offline release check. Neither account access nor authority to deploy is inferred.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const root = join(import.meta.dirname, "..");
const read = path => readFileSync(join(root, path), "utf8");
const deployment = read("wrangler.deploy.jsonc");
assert.equal(deployment, read("wrangler.jsonc"), "Deployment configs diverged");
const config = JSON.parse(deployment.replace(/^\s*\/\/.*$/gm, ""));
assert.equal(config.name, "personal-ai-office");
assert.equal(config.main, "src/index.ts");
assert.equal(config.observability.enabled, false);
assert.equal(config.d1_databases.length, 1);
const db = config.d1_databases[0];
assert.equal(db.binding, "DB");
assert.equal(db.database_name, config.name);
assert.match(db.database_id, /^[0-9a-f-]{36}$/);
assert.equal(config.kv_namespaces, undefined);
assert.equal(config.triggers, undefined);
assert.equal(config.vars, undefined);
execFileSync(join(root, "node_modules/.bin/wrangler"), [
  "deploy", "--dry-run", "--config", "wrangler.deploy.jsonc", "--minify", "--outdir", "dist-min",
], { cwd: root, stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
const bundle = join(root, "dist-min/index.js");
assert(statSync(bundle).size > 0);
const bytes = gzipSync(readFileSync(bundle), { level: 9 }).length;
assert(bytes <= 3 * 1024 * 1024, "Worker exceeds free-plan compressed bundle size");
console.log("Configuration and dry-run bundle OK (%d compressed bytes). No deployment performed.", bytes);
