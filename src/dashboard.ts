// Embedded into the chat page so the same in-memory bearer session is used.
// All participant-supplied text is rendered through textContent.
export const dashboardStyle = `
    #office {
      width: min(94vw, 760px); max-height: 90vh; padding: 0; border: 0;
      border-radius: 18px; color: var(--ink); background: var(--panel);
      box-shadow: 0 16px 56px #12263d40; overflow-wrap: anywhere;
    }
    #office::backdrop { background: #132c4680; }
    #office .toolbar {
      display: flex; align-items: center; gap: 8px; padding: 14px;
      position: sticky; top: 0; z-index: 1; background: white;
      border-bottom: 1px solid var(--line); flex-wrap: wrap;
    }
    #office h2 { margin: 0 auto 0 0; font-size: 18px; }
    #office h3 { font-size: 15px; margin: 20px 0 8px; }
    #office .content { padding: 12px 16px 20px; font-size: 14px; line-height: 1.6; }
    #office article {
      border: 1px solid var(--line); border-radius: 12px; padding: 12px;
      margin-bottom: 8px; background: white;
    }
    #office pre { white-space: pre-wrap; background: #f3f6fa; padding: 10px; border-radius: 8px; }
    #office summary { cursor: pointer; font-weight: 650; }
    #office button { min-height: 38px; }
    #office .stop { color: white; background: var(--danger); }
    #office-alert { color: var(--danger); font-weight: 650; }
    #office input[type=text] { width: 100%; padding: 8px; margin: 4px 0; font: inherit; }
    #office label { display: block; margin: 10px 0; }
    @media (max-width: 600px) {
      header { flex-wrap: wrap; }
      header .titles { flex: 1 0 100%; }
      #office .toolbar { gap: 5px; padding: 10px; }
      #office .toolbar button { font-size: 13px; padding: 7px 9px; }
    }
`;

export const dashboardMarkup = `
  <dialog id="office" aria-labelledby="office-title">
    <div class="toolbar">
      <h2 id="office-title">업무 현황</h2>
      <button id="office-stop" class="stop" hidden>긴급 중지</button>
      <button id="office-refresh" class="ghost">새로고침</button>
      <button id="office-close" class="ghost">닫기</button>
    </div>
    <div class="content">
      <div id="office-alert" role="alert"></div>
      <div id="office-status" role="status"></div>
      <div id="office-flags"></div>
      <div id="office-approvals"></div>
      <div id="office-unassigned"></div>
      <div id="office-tasks"></div>
      <div id="office-access" hidden>
        <h3>에이전트 연결</h3>
        <article>
          <div id="office-mappings"></div>
          <details>
            <summary>OS 실행 권한 연결 또는 해제</summary>
            <p>승인된 에이전트 레지스트리에서 두 ID와 권한을 먼저 확인하세요. 연결하면 해당 참여자가 OS 에이전트에 배정된 업무를 실행할 수 있습니다.</p>
            <label>Office 참여자 ID<input type="text" id="office-participant" autocomplete="off"></label>
            <label>OS Agent ID<input type="text" id="office-agent" autocomplete="off"></label>
            <label>승인된 레지스트리 버전<input type="text" id="office-registry" inputmode="numeric" autocomplete="off"></label>
            <button id="office-map" class="primary">연결 승인</button>
            <button id="office-revoke" class="danger-ghost">연결 해제</button>
          </details>
        </article>
      </div>
    </div>
  </dialog>
`;

export const dashboardScript = String.raw`
      var office = el("office");
      var officeVersion = 0;
      var officeAdmin = false;
      var officeSections = ["flags", "tasks", "approvals", "unassigned", "mappings"];
      function clearOffice() {
        officeVersion++;
        officeSections.forEach(function (name) { el("office-" + name).textContent = ""; });
        el("office-status").textContent = "";
        el("office-alert").textContent = "";
        el("office-participant").value = "";
        el("office-agent").value = "";
        el("office-registry").value = "";
      }
      function addText(container, tag, text) {
        var node = document.createElement(tag);
        node.textContent = text;
        container.appendChild(node);
        return node;
      }
      function showFlags(parent, flags) {
        var labels = {
          agent_writes_enabled: "에이전트 쓰기", new_assignments_enabled: "신규 배정",
          claim_renewal_enabled: "실행권 갱신", retry_enabled: "자동 재시도",
          auto_publish_enabled: "자동 발행"
        };
        addText(parent, "h3", "실행 설정");
        var card = addText(parent, "article", "");
        Object.keys(labels).forEach(function (key) {
          var state = flags[key] === "1" ? "허용" : flags[key] === "0" ? "중지" : "확인 불가";
          addText(card, "div", labels[key] + " · " + state);
        });
      }
      function showTasks(parent, tasks) {
        addText(parent, "h3", "최근 업무 · " + tasks.length);
        if (!tasks.length) addText(parent, "div", "표시할 업무가 없습니다.");
        tasks.forEach(function (task) {
          var card = addText(parent, "article", "");
          addText(card, "strong", task.taskId + " · r" + task.taskRevision + " · " + task.status);
          addText(card, "div", "프로젝트 " + (task.projectId || "—") + " · 담당 " + task.assignedAgentId);
          addText(card, "div", "재시도 " + task.retryCount + " / " + task.maxRetries + " · 변경 " + task.updatedAt);
          if (task.leaseExpiresAt) addText(card, "div", "실행권 만료 " + task.leaseExpiresAt);
          if (task.expiresAt) addText(card, "div", "업무 만료 " + task.expiresAt);
          if (task.publishedAt) addText(card, "div", "발행 " + task.publishedAt);
          if (task.receipt) {
            var details = addText(card, "details", "");
            addText(details, "summary", "실행 결과");
            addText(details, "pre", JSON.stringify(task.receipt, null, 2));
          }
        });
      }
      function showApprovals(parent, approvals) {
        var assignedLater = parent.id === "office-unassigned";
        addText(parent, "h3", (assignedLater ? "승인 완료 · 배정 대기 " : "승인 대기 · ") + approvals.length);
        if (!approvals.length) addText(parent, "div", "대기 중인 요청이 없습니다.");
        approvals.forEach(function (item) {
          var card = addText(parent, "article", "");
          addText(card, "strong", item.title);
          var stateLabel = item.assignmentState === "expired" ? "만료됨 · 재배정 불가"
            : item.assignmentState === "mapping_unavailable" ? "담당 연결 없음 · 배정 불가"
            : item.assignmentState === "assigned" ? "배정됨"
            : item.assignmentState === "actionable" ? "배정 가능" : item.status;
          var expiry = item.expiresAt
            ? " · 만료 " + new Date(item.expiresAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) + " JST" : "";
          addText(card, "div", stateLabel
            + (item.assignedAgentId ? " · 담당 " + item.assignedAgentId : "")
            + " · 요청자 " + item.requestedBy + expiry);
          var details = addText(card, "details", "");
          addText(details, "summary", "상세 · " + item.kind + " · " + item.id);
          addText(details, "pre", item.body);
          addText(details, "pre", JSON.stringify(item.payload, null, 2));
          if (!officeAdmin || item.status !== (assignedLater ? "approved" : "pending")) return;
          var task = item.kind === "task";
          if (assignedLater && !task) return;
          if (item.assignmentState === "expired") {
            addText(details, "div", "만료된 승인은 재배정할 수 없습니다. 새 승인이 필요합니다.");
            return;
          }
          if (item.assignmentState === "mapping_unavailable") {
            addText(details, "div", "담당 에이전트 연결이 해제되어 배정할 수 없습니다. 연결을 확인하거나 새 승인을 요청하세요.");
            if (assignedLater) return;
          }
          var label = assignedLater ? "업무 배정" : task ? "승인 후 배정" : "승인";
          var approve = addText(details, "button", label);
          approve.className = "primary";
          if (item.assignmentState === "mapping_unavailable") approve.disabled = true;
          var reject = assignedLater ? null : addText(details, "button", "거절");
          async function decide(accept) {
            if (!officeAdmin || !office.open) return;
            var action = accept ? label : "거절";
            if (!window.confirm(item.id + " 요청을 " + action + "하시겠습니까?")) return;
            approve.disabled = true;
            if (reject) reject.disabled = true;
            var approved = assignedLater;
            try {
              var result = action + " 처리됨";
              if (!assignedLater) {
                // One action: the server decides and, for task approvals,
                // assigns the exact reviewed payload idempotently (#18).
                var decided = await api("/api/approvals/" + encodeURIComponent(item.id) + "/decision", {
                  method: "POST",
                  body: JSON.stringify({ decision: accept ? "approve" : "reject", assign: accept && task })
                });
                approved = accept;
                if (decided.task) {
                  result = decided.task.taskId + " · r" + decided.task.taskRevision + " 배정됨 · " + decided.task.status;
                }
              } else if (task) {
                var created = await api("/api/tasks", { method: "POST", body: JSON.stringify(item.payload) });
                result = created.task.taskId + " · r" + created.task.taskRevision + " 배정됨 · " + created.task.status;
              }
              if (office.open) await refreshOffice(result);
            } catch (err) {
              if (err.status === 401) return handleAuthFailure();
              if (office.open) await refreshOffice(err.message
                ? "처리 실패: " + err.message
                : approved && task
                  ? "승인 완료 · 배정을 확인하지 못했습니다. 업무 현황을 확인하고 배정 대기에서 다시 시도하세요."
                  : "결과를 확인하지 못했습니다. 최신 상태를 확인하세요.");
            }
          }
          approve.addEventListener("click", function () { decide(true); });
          if (reject) {
            reject.className = "danger-ghost";
            reject.addEventListener("click", function () { decide(false); });
          }
        });
      }
      async function refreshOffice(message) {
        clearOffice();
        office.scrollTop = 0;
        var version = officeVersion;
        el("office-status").textContent = "불러오는 중…";
        async function section(name, path, render) {
          var parent = el("office-" + name);
          try {
            var data = await api(path);
            if (officeVersion === version) render(parent, data[name === "unassigned" ? "approvals" : name]);
          } catch (err) {
            if (officeVersion !== version) return;
            if (err.status === 401) return handleAuthFailure();
            parent.textContent = name + " 조회 실패 · 상태를 확인할 수 없습니다.";
          }
        }
        await Promise.all([
          officeAdmin && section("mappings", "/api/admin/mappings", function (parent, mappings) {
            mappings.forEach(function (m) {
              addText(parent, "div", m.participantId + " → " + m.agentId + " · v" + m.registryRevision);
            });
          }),
          officeAdmin && section("flags", "/api/admin/flags", showFlags),
          section("approvals", "/api/approvals?status=pending", showApprovals),
          officeAdmin && section("unassigned", "/api/approvals?status=approved&unassigned=1", showApprovals),
          section("tasks", "/api/tasks", showTasks)
        ]);
        if (officeVersion === version) {
          el("office-status").textContent = (message ? message + " · " : "") + "조회 " + new Date().toLocaleTimeString();
        }
      }
      async function officePost(path, body, message) {
        if (!officeAdmin || !office.open) return;
        try {
          await api(path, { method: "POST", body: JSON.stringify(body) });
          if (office.open) await refreshOffice(message);
        } catch (err) {
          if (err.status === 401) return handleAuthFailure();
          el("office-alert").textContent = "처리 결과를 확인할 수 없습니다. 새로고침 후 상태를 확인하세요.";
        }
      }
      function changeMapping(revoke) {
        var participant = el("office-participant").value.trim();
        var agent = revoke ? null : el("office-agent").value.trim();
        var revision = Number(el("office-registry").value);
        if (!revoke && (!Number.isSafeInteger(revision) || revision <= 0)) {
          el("office-alert").textContent = "승인된 레지스트리 버전을 양의 정수로 입력하세요.";
          return;
        }
        if (!participant || agent === "") {
          el("office-alert").textContent = "연결할 ID를 입력하세요. 해제에는 Office 참여자 ID만 필요합니다.";
          return;
        }
        if (!window.confirm(revoke ? participant + " 연결을 해제하시겠습니까?" :
            participant + " 참여자에게 " + agent + " (v" + revision + ") 업무 실행 권한을 부여하시겠습니까?")) return;
        officePost("/api/admin/mappings", {participant_id: participant, agent_id: agent, registry_revision: revoke ? undefined : revision}, "연결 설정 변경됨");
      }
      el("office-map").addEventListener("click", function () { changeMapping(false); });
      el("office-revoke").addEventListener("click", function () { changeMapping(true); });
      el("office-stop").addEventListener("click", function () {
        if (!window.confirm("에이전트 쓰기, 신규 배정, 실행권 갱신, 자동 재시도 및 발행을 중지하시겠습니까? 이미 시작된 외부 작업은 별도 확인이 필요합니다.")) return;
        officePost("/api/admin/stop", {}, "긴급 중지 요청 처리됨");
      });
      el("office-toggle").addEventListener("click", function () {
        if (!me || !signedIn()) return;
        officeAdmin = me.isAdmin && me.kind === "human";
        el("office-stop").hidden = el("office-access").hidden = !officeAdmin;
        office.showModal();
        refreshOffice();
      });
      el("office-refresh").addEventListener("click", function () { refreshOffice(); });
      el("office-close").addEventListener("click", function () { office.close(); });
      office.addEventListener("close", clearOffice);
`;
