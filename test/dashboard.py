"""Optional browser regression: python test/dashboard.py [local Worker port].

Requires Playwright for Python and Chromium. Only the HTML response is real.
Every API call is intercepted, including approvals, mapping changes and stops.
"""
from shutil import which
import sys
from playwright.sync_api import sync_playwright, expect

origin = "http://127.0.0.1:" + str(int(sys.argv[1]) if len(sys.argv) > 1 else 8787)
probe = "<img src=x onerror=alert(1)>"
writes = []
payload = {"scope": probe, "manifest": {"task_id": "demo", "revision": 2}}
previous = {"scope": "earlier", "manifest": {"task_id": "previous", "revision": 1}}
errors = []


def handle(route):
    req = route.request
    if req.url == origin + "/" and req.method == "GET":
        return route.continue_()
    if not req.url.startswith(origin + "/api/"):
        errors.append("Unexpected network request")
        return route.abort()
    path = req.url[len(origin):]
    if path == "/api/browser-session":
        assert req.headers["x-office-browser"] == "1"
        return route.fulfill(json={"active": False})
    identity = req.headers.get("authorization", "")
    admin = identity == "Bearer fixture-admin"
    if not admin and (identity != "Bearer fixture-agent" or path.startswith("/api/admin")):
        errors.append("Unexpected authorization")
        return route.fulfill(status=403, json={})
    if req.method == "POST":
        writes.append((path, req.post_data_json))
        if path == "/api/tasks":
            manifest = req.post_data_json["manifest"]
            return route.fulfill(json={"task": {"taskId": manifest["task_id"],
                "taskRevision": manifest["revision"], "status": "pending"}})
        if path.endswith("/decision") and req.post_data_json.get("assign"):
            return route.fulfill(json={"approval": {"id": "item", "status": "approved"},
                "task": {"taskId": "demo", "taskRevision": 2, "status": "pending"}})
        return route.fulfill(json={"ok": True})
    responses = {
        "/api/me": {"participant": {"id": "viewer", "kind": "human" if admin else "agent",
                                    "isAdmin": admin}},
        "/api/tasks": {"tasks": [{"taskId": "demo", "taskRevision": 2, "status": "claimed",
                                  "assignedAgentId": "worker", "retryCount": 1,
                                  "maxRetries": 2, "updatedAt": "2026-01-01"}]},
        "/api/approvals?status=pending": {"approvals": [{
            "title": "request", "body": probe, "id": "item", "kind": "task",
            "status": "pending", "requestedBy": "worker", "payload": payload
        }]},
        "/api/approvals?status=approved&unassigned=1": {"approvals": [{
            "title": "earlier", "body": "earlier", "id": "previous", "kind": "task",
            "status": "approved", "requestedBy": "worker", "payload": previous
        }]},
        "/api/admin/flags": {"flags": {"agent_writes_enabled": "0" if writes else "1"}},
        "/api/admin/mappings": {"mappings": []},
    }
    route.fulfill(json=responses.get(path, {"messages": [], "participants": []}))


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=which("chromium"))
    page = browser.new_page(viewport={"width": 360, "height": 740})
    page.set_default_timeout(5000)
    page.route("**/*", handle)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("dialog", lambda d: d.accept())
    page.add_init_script("""window.violations = [];
        document.addEventListener("securitypolicyviolation", e => violations.push(e.effectiveDirective));""")
    policy = page.goto(origin).headers["content-security-policy"]
    assert "unsafe-inline" not in policy and "script-src 'sha256-" in policy
    for role in ("admin", "agent"):
        expect(page.locator("#office-toggle")).to_be_hidden()
        expect(page.locator("#remember")).not_to_be_checked()
        page.fill("#token-input", "fixture-" + role)
        page.click("#login-form button")
        page.click("#office-toggle")
        expect(page.locator("#office-tasks")).to_contain_text("demo · r2 · claimed")
        page.click("#office-approvals summary")
        expect(page.locator("#office-approvals pre").last).to_contain_text(probe)
        assert not page.locator("#office img").count()
        assert not page.evaluate("localStorage.getItem('duet-room-token')")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if role == "admin":
            approve = page.locator("#office-approvals .primary")
            expect(page.locator("#office-approvals input")).to_have_count(0)
            approve.click()
            expect(page.locator("#office-status")).to_contain_text("demo · r2 배정됨 · pending")
            page.click("#office-unassigned summary")
            page.click("#office-unassigned .primary")
            expect(page.locator("#office-status")).to_contain_text("previous · r1 배정됨 · pending")
            page.click("#office-access summary")
            page.fill("#office-participant", "worker")
            page.fill("#office-agent", "codex")
            page.fill("#office-registry", "2")
            page.click("#office-map")
            expect(page.locator("#office-status")).to_contain_text("연결 설정 변경됨")
            page.click("#office-stop")
            expect(page.locator("#office-status")).to_contain_text("긴급 중지 요청 처리됨")
            expect(page.locator("#office-flags")).to_contain_text("에이전트 쓰기 · 중지")
            assert writes == [
                ("/api/approvals/item/decision", {"decision": "approve", "assign": True}),
                ("/api/tasks", previous),
                ("/api/admin/mappings", {"participant_id": "worker", "agent_id": "codex",
                                         "registry_revision": 2}),
                ("/api/admin/stop", {}),
            ]
        else:
            expect(page.locator("#office-stop")).to_be_hidden()
            expect(page.locator("#office-access")).to_be_hidden()
            expect(page.locator("#office-approvals button")).to_have_count(0)
        assert not page.evaluate("window.violations")
        page.click("#office-close")
        page.click("#change-token")
        expect(page.locator("#login")).to_be_visible()
    assert not errors, errors
    browser.close()
    print("ok  Mobile dashboard, CSP, untrusted text, approval, mapping, stop and role isolation")
