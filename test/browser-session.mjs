import assert from "node:assert/strict";

export async function testBrowserSession(mf, db, headers) {
  const origin = "https://office.test";
  const path = "/api/browser-session";
  const browser = { origin, "x-office-browser": "1", "sec-fetch-site": "same-origin" };
  const request = (url, method, fields, body) =>
    mf.dispatchFetch(origin + url, { method, headers: fields, body: JSON.stringify(body) });
  const issue = async (who, extra = {}) =>
    request(path, "POST", { ...headers(who), ...browser, ...extra });
  assert.equal((await issue("muse")).status, 403);
  assert.equal((await issue("user", { origin: "https://other.test" })).status, 403);
  assert.equal((await issue("user", { "x-office-browser": "" })).status, 403);
  async function login() {
    const session = await issue("user");
    assert.equal(session.status, 201);
    const cookieHeader = session.headers.get("set-cookie");
    for (const field of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"]) {
      assert(cookieHeader.includes(field));
    }
    const cookie = cookieHeader.split(";")[0];
    assert.match(cookie, /^__Host-office-session=[0-9a-f]{64}$/);
    const discover = await request(path, "GET", { cookie, "x-office-browser": "1" });
    const { active, csrf } = await discover.json();
    assert(active && csrf && !cookie.includes(csrf));
    return { cookie, origin, "x-office-csrf": csrf };
  }
  const auth = await login();
  const cookie = auth.cookie;
  const me = "/api/me";
  assert.equal((await request(me, "GET", auth)).status, 200);
  assert.equal((await request(me, "GET", { cookie })).status, 403);
  assert.equal((await request(path, "GET", { cookie, ...browser, "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await request(me, "GET", { ...auth, authorization: "Bearer invalid" })).status, 401);
  for (const url of ["/mcp", "/api/task-session", "/api/admin/oauth-bindings"]) {
    assert.equal((await request(url, "POST", auth)).status, 401);
  }
  for (const fields of [
    { cookie, origin }, { ...auth, origin: "https://other.test" },
    { ...auth, origin: "" }, { ...auth, "x-office-csrf": "invalid" },
  ]) assert.equal((await request("/api/admin/stop", "POST", fields, {})).status, 403);
  const approved = "/api/approvals?status=approved&unassigned=1";
  assert.equal((await request(approved, "GET", auth)).status, 200);
  const logout = await request(path, "DELETE", auth);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await request(me, "GET", auth)).status, 401);
  const expiring = await login();
  await db.prepare("UPDATE browser_sessions SET expires_at=datetime('now')").run();
  assert.equal((await request(me, "GET", expiring)).status, 401);
  const rotated = await login();
  await db.prepare("UPDATE browser_sessions SET parent_hash='invalid'").run();
  assert.equal((await request(me, "GET", rotated)).status, 401);
  console.log("ok  Browser opt-in, CSRF, OAuth/MCP isolation, logout, expiry and rotation");
}
