// Exercise both Worker bundles against ONE disposable local D1 database.
// The synchronous release runner operates on its SQLite file only while
// workerd is stopped. No network calls, real credentials or backups.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { unstable_splitSqlQuery } from "wrangler";
import { migrate } from "../scripts/migrations.mjs";

const fromWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = fromWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = fromWrangler("miniflare");

async function bundle(entry) {
  const { outputFiles } = await build({
    entryPoints: [entry], nodePaths: [resolve("node_modules")],
    bundle: true, write: false, format: "esm", target: "es2022",
    external: ["node:*", "cloudflare:*"], conditions: ["workerd", "worker"],
  });
  return outputFiles[0].text;
}

const messages = "rooms/lobby/messages";
async function runWorker(script, d1Persist, tokens, exercise) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    script, modules: true, compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"], resourcePersistencePath: d1Persist,
    outboundService: () => new Response(null, {status: 403}),
  }));
  async function api(who, path, body, expected = 200) {
    const response = await mf.dispatchFetch("http://localhost/api/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...(who ? { authorization: "Bearer " + tokens[who] } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, who + " " + path + " returned " + response.status);
    return response.json();
  }
  try {
    await exercise(api, await mf.getD1Database("DB"));
  } finally {
    await mf.dispose();
  }
}

function upgrade(directory, expected) {
  const paths = readdirSync(directory, {recursive: true}).filter(p => {
    if (!p.endsWith(".sqlite")) return false;
    // Miniflare may also persist internal metadata databases.
    const candidate = new DatabaseSync(join(directory, p), {readOnly: true});
    try {
      return !!candidate.prepare("SELECT 1 FROM sqlite_master WHERE name='participants'").get();
    } finally {
      candidate.close();
    }
  });
  assert.equal(paths.length, 1, "Expected exactly one ephemeral D1 database");
  const db = new DatabaseSync(join(directory, paths[0]));
  try {
    const sql = text => /^(SELECT|PRAGMA)/i.test(text) ? db.prepare(text).all() : db.exec(text);
    // Preserve every historical field, including identity and ACL state,
    // while allowing additive columns on the upgraded tables.
    const snapshot = ["participants", "rooms", "room_members", "messages",
      "reactions", "message_mentions", "attachments", "approvals"].map(table => {
      const fields = sql(`PRAGMA table_info(${table})`).map(r => r.name).join(",");
      const query = `SELECT ${fields} FROM ${table} ORDER BY rowid`;
      const rows = sql(query);
      assert(rows.length > 0, "Missing synthetic data for " + table);
      return { table, query, rows };
    });
    assert.deepEqual(migrate(sql), expected);
    assert.deepEqual(migrate(sql), []);
    if (expected.length) {
      assert.deepEqual(sql("SELECT id FROM schema_migrations ORDER BY id").map(row => row.id), expected);
      assert.equal(sql("SELECT count(*) AS n FROM oauth_bindings")[0].n, 0);
    }
    for (const { table, query, rows } of snapshot) {
      assert(isDeepStrictEqual(sql(query), rows), table + " changed during migration");
    }
    assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
    assert.deepEqual(sql("PRAGMA foreign_key_check"), []);
    assert.equal(sql("SELECT upload_state FROM attachments")[0].upload_state, "ready");
    assert.equal(sql("SELECT decided_by FROM approvals")[0].decided_by, null);
    assert.equal(sql("SELECT mapping_id FROM approvals")[0].mapping_id, null);
    assert.equal(sql("SELECT client_msg_hash FROM messages WHERE id=1")[0].client_msg_hash, null);
  } finally {
    db.close();
  }
}

export async function rehearseRollback(ref, files) {
  const dir = mkdtempSync(join(tmpdir(), "office-rollback-"));
  const persist = join(dir, "d1");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  try {
    // Extract only the pinned Worker's TypeScript source. Never check out
    // another branch or execute installation scripts from the old tree.
    const source = git("ls-tree", "--name-only", ref + ":src").trim().split("\n");
    for (const file of source) {
      assert.match(file, /^[\w-]+\.ts$/);
      writeFileSync(join(dir, file), git("show", ref + ":src/" + file));
    }
    const old = await bundle(join(dir, "index.ts"));
    const current = await bundle("src/index.ts");
    const seed = spawnSync(process.execPath, ["scripts/seed.mjs"], { encoding: "utf8" });
    assert.equal(seed.status, 0);
    const tokens = Object.fromEntries(seed.stderr.trim().split("\n").map(line => line.split("\t")));
    const run = (script, exercise) => runWorker(script, persist, tokens, exercise);
    const keyed = { text: "after migration", client_msg_id: "stable", reply_to: 1 };

    await run(old, async (api, db) => {
      for (const sql of [git("show", ref + ":schema.sql"), seed.stdout]) {
        await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
      }
      await api(null, messages, undefined, 401);
      await api("user", "tasks", undefined, 404);
      const initial = await api("user", messages, { text: "@muse before migration" }, 201);
      assert.equal(initial.sent.id, 1);
      await db.batch([
        db.prepare("INSERT INTO reactions(message_id,participant_id,emoji) VALUES(1,'muse','👍')"),
        db.prepare("INSERT INTO attachments(id,room_id,uploader_id,message_id,name,content_type,size) VALUES('old-file','lobby','user',1,'sample.txt','text/plain',5)"),
        db.prepare("INSERT INTO approvals(id,title,body,status,requested_by) VALUES('legacy','Old','Sample','approved','muse')"),
        db.prepare("UPDATE participants SET deleted_at=datetime('now') WHERE id='duet'"),
      ]);
    });

    upgrade(persist, files);
    const checkNew = async api => {
      await api("duet", messages, undefined, 401);
      assert.deepEqual((await api("user", "admin/mappings")).mappings, []);
      assert.equal((await api("user", "admin/flags")).flags.auto_publish_enabled, "0");
      await api("muse", "admin/flags", undefined, 403);
    };
    await run(current, async (api, db) => {
      await checkNew(api);
      // Only a local D1 revocation fixture. No provider grant or token is issued.
      await db.prepare(`INSERT INTO oauth_bindings
        (id, participant_id, client_id, subject, provider, scopes, participant_token_hash, granted_by)
        SELECT 'fixture',id,'local-client',id,'fixture','mcp:read',token_hash,'user'
        FROM participants WHERE id='muse'`).run();
      const revoke = {binding_id: "fixture"};
      await api("muse", "admin/oauth-bindings", revoke, 403);
      assert.equal((await api("user", "admin/oauth-bindings", revoke)).revoked, 1);
      const before = await api("muse", messages);
      assert.equal(before.messages[0].body, "@muse before migration");
      assert.equal((await api("user", messages, keyed, 201)).sent.id, 2);
      await api("user", "admin/flags", {key: "retry_enabled", value: 0});
    });

    await run(old, async api => {
      await api("user", "tasks", undefined, 404);
      await api("duet", messages, undefined, 401);
      const history = await api("user", messages);
      assert.deepEqual(history.messages.map(row => row.id), [1,2]);
      assert.equal(history.messages[1].body, keyed.text);
      const sent = await api("user", messages, { text: "during rollback", reply_to: 2 }, 201);
      assert.equal(sent.sent.id, 3);
    });

    upgrade(persist, []);
    await run(current, async api => {
      await checkNew(api);
      assert.equal((await api("user", "admin/flags")).flags.retry_enabled, "0");
      const { bindings } = await api("user", "admin/oauth-bindings");
      assert.equal(bindings.length, 1);
      assert.equal(bindings[0].revokedBy, "user");
      assert(bindings[0].revokedAt);
      const duplicate = await api("user", messages, keyed);
      assert.equal(duplicate.sent.id, 2);
      assert.equal(duplicate.sent.duplicate, true);
      await api("user", messages, { ...keyed, reply_to: 3 }, 409);
      const history = await api("muse", messages);
      assert.deepEqual(history.messages.map(row => row.id), [1,2,3]);
      assert.equal(history.messages[2].body, "during rollback");
    });
    console.log("Seeded D1, Worker upgrade, code rollback and re-upgrade OK", ref);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
