# Office 통합 후보 운영 안내

## 승인과 업무 인계

모든 API는 HTTPS에서 Authorization Bearer 헤더로 호출한다. 브라우저는 페이지 메모리에만 토큰을 두며 새로 고침하면 다시 로그인한다. 사람 관리자만 참여자 관리, 매핑, 결정, 배정, 취소, 내부 발행, 운영 제어와 보존 처리를 할 수 있다. 토큰은 계정 소유자를 대신하므로 외부 모델이나 대화에 전달하지 않는다. 운영 원본은 기존 OS 규칙에 따른다.

1. 사람 관리자가 승인된 외부 레지스트리에서 활성 상태, 계정, 범위와 버전을 확인한다. 업무 화면 또는 `POST /api/admin/mappings`로 `participant_id`, `agent_id`, 양의 정수 `registry_revision`을 명시한다. 연결 목록은 같은 경로에서 GET으로 조회한다. 해제하려면 `agent_id: null`을 보낸다. 해제 후 다시 연결해도 이전 업무, 승인과 단기 세션은 복구되지 않는다. 미연결 상태에서 제출한 요청은 다시 제출한다.
2. 에이전트나 관리자가 `POST /api/approvals`로 `kind: "task"`, title, body, payload를 제출한다. payload에는 manifest, manifest_ref, max_retries(기본 0, 최대 10)를 넣는다. [가상 예제](../test/os-fixtures.mjs)를 참고한다. 서버가 manifest.approval_ref를 새 요청 UUID로 바꾼다. 이 값만 복사해서는 실행할 수 없다.
3. 관리자는 업무 화면에서 원문과 권한을 검토하고 `POST /api/approvals/{id}/decision`에 decision을 approve, reject 또는 review로 제출한다. 최초 결정만 유효하다. review인 경우 수정하여 새로 요청한다. Telegram은 업무 승인을 대행할 수 없다.
4. 배정은 별도 동작이다. 관리자가 `GET /api/approvals/{id}`에서 승인된 approval.payload를 그대로 `POST /api/tasks`의 본문으로 보낸다. 최초 revision은 1이며 이전 업무가 종결되면 같은 프로젝트에 연속 번호를 사용한다. 진행 중 업무는 `POST /api/tasks/{id}/cancel`에 task_revision을 보내 취소한다. 이전 버전에서 생성한 업무는 관리자가 상태를 정리하고 새로 승인한다.
5. 수행자는 `GET /api/tasks` 또는 `GET /api/tasks/{id}?task_revision=1`로 확인한다. `POST /api/tasks/{id}/claim`에 task_revision과 선택적으로 lease_seconds(1~86400, 기본 900)를 보낸다. 성공 응답 task.claimId를 보관한다. 조회로 실행권을 획득할 수 없다. 같은 경로의 끝을 renew로 바꾸고 claim_id를 추가하여 갱신한다. 만료된 읽기 전용 업무는 새 claim 시 한도 내에서만 재시도된다. 외부 생성 작업은 자동 재시도하지 않는다. 실행권 응답 유실 시 외부 결과를 먼저 대조한다.
6. complete에는 task_revision, claim_id, receipt_ref와 OS receipt가 필요하다. 완료 근거와 결과 검증을 대조한다. 다른 에이전트의 검수는 검수자를 별도로 매핑하고 검수 허용 자료만 input_refs로 명시한 별도 읽기 업무로 승인한다. 원 업무의 토큰이나 실행권은 공유하지 않는다. OS 인계 기록은 원본 handoff 스키마를 따른다.
7. 관리자가 검수를 마친 완료 건에 `POST /api/tasks/{id}/publish`와 task_revision을 보내면 Office 내부에 발행 시점과 담당자가 기록된다. auto_publish_enabled는 기본적으로 꺼져 있다. 외부 발송이나 외부 레지스트리 쓰기는 수행하지 않는다. 발행한 건의 검토 제안은 `GET /api/tasks/{id}/proposals?task_revision=1`에서 관리자가 조회한다.

## 연결과 중지

- MCP의 /mcp에서 list_tasks, get_task, claim_task, renew_task, complete_task, request_approval을 호출한다. 경로 ID는 task_id로 전달한다. 오류 응답 또는 isError가 오면 실행을 중단한다. 401은 인증, 403은 권한, 404는 가시 범위, 409는 상태 충돌, 503은 실행 제어와 서비스 가용성을 점검한다.
- 매핑된 에이전트의 원래 인증으로 `POST /api/task-session`을 호출하면 15분간 유효한 단일 REST 세션이 발급된다. 같은 에이전트의 새 발급은 이전 세션을 대체한다. 원 인증으로 같은 경로에 DELETE를 보내 폐기한다. 업무 목록·단건 조회와 claim, renew, complete만 허용하며 MCP, 채팅, 승인, 관리 기능은 거부한다.
- 긴급 중지 버튼 또는 `POST /api/admin/stop`은 5개 플래그를 함께 끄고 기존 실행권을 만료시킨다. 이미 외부에서 실행 중인 작업은 외부 시스템에서도 중지하고 결과를 확인한다. 조회 장애 시 실행은 차단되며 화면의 중지 표시는 실제 저장 성공의 증거가 아니다. 복구 후 GET /api/admin/flags를 다시 점검한다. 재개는 승인된 항목만 같은 경로에 POST로 key와 value(0 또는 1)를 보낸다. 실행권은 다시 얻어야 한다.
- 가동 중지나 연결 해제는 이미 다운로드한 자료를 회수하지 못한다. 외부 계정과 OAuth 권한은 별도로 점검한다.

## 보존 및 삭제

승인된 보존 기한에 따라 사람 관리자가 자신이 속한 방에서만 `POST /api/admin/retention`을 실행한다. 예제 형식은 아래와 같다. 실제 삭제 전 별도로 범위와 기한을 확인한다.

```json
{"room_id":"example","before":"2026-01-01T00:00:00.000Z","confirm":"PURGE:example"}
```

초 단위 경계 이전의 메시지를 요청당 최대 50개 처리한다. redacted가 0이 될 때까지 반복한다. 본문, 답글 연결, 고정, 멘션, 반응, 요청 해시와 파일 메타데이터를 제거한다. ID, 작성자, 시각과 중복 방지 키는 남는다. pending_files가 양수이면 KV 연결 상태와 관리자용 /api/files/cleanup 재시도를 확인한다. 삭제 대기 중인 파일은 API에서 읽을 수 없다. 백업, 외부 사본, 승인·업무 감사 기록은 이 API의 대상에서 제외한다. 자동 삭제 기간은 별도로 정하지 않는다. 키와 참조에는 개인정보나 비밀을 넣지 않는다.
