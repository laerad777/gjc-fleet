# GJC Fleet

기존 GJC 실행을 여러 노드에 배정하는 **독립 로컬 모듈**입니다. CLI와 TypeScript API, SQLite 기반 예약·중복 방지, 정확한 Git 입력, 공개 Coordinator 연결, 질문 전달과 결과 수집을 제공합니다. 새 코딩 에이전트나 상주 작업 서버를 만들지 않습니다.

**현재 상태는 부분 구현·검증 단계이며, 전체 Fleet 수용 완료가 아닙니다.** 실제 두 노드 실행, 실제 workflow 승인 소비, Windows 실행, 모든 장애 복구는 아직 인수되지 않았습니다. 구체적 제한은 [ACCEPTANCE.md](ACCEPTANCE.md), 라이선스와 출처는 [NOTICE.md](NOTICE.md), 향후 편입 경계는 [UPSTREAM.md](UPSTREAM.md)를 참조하세요.

## 준비와 설치

- Bun 1.3 이상, Git, 실행 대상 노드의 기존 GJC 공개 CLI가 필요합니다. 실제 검사한 Bun 버전은 검증 기록에 보관합니다.
- npm 의존성·설치 스크립트가 없습니다. `bun install`이나 전역 설치는 필요하지 않습니다.
- macOS·Linux는 핸들에 고정한 `openat`, Windows는 kernel32 읽기와 ntdll 핸들 상대 게시를 사용합니다. Windows 실제 native/DACL·backup·전체 suite 증거가 있으나 모든 ACL/적대적 inode CAS·전체 운영 인수는 아닙니다. reader는 read 전에 최종 canonical 파일 경로가 held root+검증된 요청 parts와 정확히 같아야 합니다. root 내부 `.gjc`로 향하는 junction alias도 거절하며 case/8.3 spelling alias에는 보수적으로 실패합니다. controlled 계약과 실제 OS 증거는 구분합니다.
- 이미 인증된 SSH 연결을 사용할 수 있습니다. 키·신뢰등록·서비스·provider/모델·자격증명은 이 모듈이 변경하지 않습니다.

```sh
bun src/cli.ts --help
bun test test
bun run build
```

`bun run build`는 `.local/build`에 Bun용 실행 코드를 만듭니다. 의존성 다운로드나 배포는 하지 않습니다. 정적 타입 검사와는 다릅니다.

## 먼저 기존 노드 상태 확인

### 실행 영수증 없는 종료와 늦은 영수증

정확한 세션·턴의 공개 read_turn과 원 runtime command의 `turn.result`가 "끝났지만 receipt가 missing/absent"를 같은 사실로 60초 이상 간격의 연속 적용 poll 두 번에서 보이면(사이에 다른 적용 poll·불명 poll이 있으면 다시 시작) `failed`로 확정하고 예약을 한 번 해제합니다. `result.settlement`는 `failed_without_receipt` 또는 `ended_without_receipt`, receiptState, 제어문자 제거·자격증명 가림·1 KiB 상한의 원인, `settledAt`, `lateObservationUntil`을 담습니다. 완료 턴은 SDK `live:true`인 idle `completed` 세션이거나 `ended_at`이 있는 ended/errored 세션일 때만 확정합니다. 검증·테스트는 거절하며 `result TASK_ID`(ARGV 없음)로 결과를 미검증 증거(`not_run`)로만 회수할 수 있습니다. Clawhip collect는 처음부터 거절합니다.

확정 후 24시간(`LATE_RECEIPT_WINDOW_MS`, 확정 poll의 Fleet 시각 기준) 동안 `poll`은 같은 세션·턴과 확정 당시의 runtime command/turn만 읽기 전용으로 다시 조회합니다. 그 정확한 command에 정상 경로가 인정하는 receipt(terminal_ok 또는 failed)가 나타나면 `late_receipt_contradiction` 감사 이벤트와 `result.lateReceipt`(status, digest, terminalAt, 구조화 outcome, ID, 관측 시각)를 남기고 대시보드·CLI(`show`, `tasks`, `poll`)에 표시합니다. phase는 `failed`로 유지하고 해제된 예약은 다시 잡지 않습니다. `deferTerminalRelease` 저장소에서는 확정된 슬롯이 자원 반환(`return`, `return-override`) 또는 보관까지 유지되며, 그동안에도 늦은 영수증 기록과 승인은 같게 동작하고 예약 상태를 바꾸지 않습니다. 첫 기록, 창 종료, 보관 중 먼저 오는 시점에 관측을 멈추며 보관된 작업은 다시 관측하지 않습니다. 다른 턴·세션·command의 receipt는 기록하지 않습니다.

`bun src/cli.ts --db /absolute/own/fleet.sqlite task accept-late-receipt TASK_ID --reason '확인 근거'`(API `fleet.acceptLateReceipt(id, {reason}, actor)`)는 기록된 늦은 `terminal_ok`만 새 정확 조회로 같은 digest를 재확인한 뒤 `late_receipt_accepted`를 감사하고 `completed_unverified`로 옮깁니다. 성공은 이후 일반 검증기 `result TASK_ID ARGV.json`이 통과할 때만입니다. 늦은 `failed` receipt는 승인할 수 없습니다. 확정된 `failed` 작업은 기존 규칙대로 보관할 수 있고 `archivedFrom.result`에 settlement와 lateReceipt가 남습니다.

### 정산 증거표: 증거 × receipt → phase / 예약 / 집계

`poll`은 매 관측에서 아래 표로만 phase를 정합니다(위에서 아래로 첫 일치). "집계"는 대시보드 `summary`입니다. 보고된 실패(공개 턴 `failed`, runtime 기록 `failed`, failed outcome, 비어 있지 않은 runtime `error`, 예: `agent_error`, `prompt_deadline_exceeded`)는 그 자체로 턴이 끝났다는 증거도, 결과의 증거도 아닙니다.

| 증거 | runtime receipt | phase | 예약 | 집계 |
|---|---|---|---|---|
| 대기 중 질문 | 무관 | `approval_required` | 유지 | activeTasks 아님 |
| 연속 두 관측(≥60초) 동일 "끝남·receipt 없음" | missing/absent | `failed` (`result.settlement`, 24시간 늦은 영수증 관측) | 해제 1회 | failedTasks |
| 정확한 command의 durable `failed` receipt(정상 경로가 인정하는 code/provenance, 확인된 전달 ID) | present, failed | `failed` (executionTerminal) | 해제 1회 | failedTasks |
| 성공 terminal 조건(agent_end, live idle SDK, 완전한 질문 조회) | present 또는 일치 | 실행 상태 `failed`면 `failed`, 아니면 `completed_unverified` | 해제(`deferTerminalRelease`면 자원 반환까지 유지) | failedTasks / 미검증 |
| 보고된 실패, 위 어느 것도 아님 | missing/absent/불완전 | `completed_unverified`(executionTerminal false), reason `execution_failure_reported_end_unproven` | 유지 | unsettledTasks 중 `failureReportedTasks` |
| 그 밖의 공개 턴 `completed`/`cancelled`/`superseded` | 불완전 | `completed_unverified`(executionTerminal false) | 유지 | unsettledTasks 중 `provisionalTasks` |
| 그 밖 | 무관 | `active` | 유지 | activeTasks |

`activeTasks`는 실제 실행 중 phase(preparing·dispatching·active)인 작업 수입니다. 종료 증거 없이 슬롯을 쥔 `completed_unverified` 작업은 `unsettledTasks`로 따로 세며(`approval_required`는 여기에 포함되지 않음) `provisionalTasks`·`failureReportedTasks`는 그 안의 내역입니다. 끝났다는 증거가 없는 실패 보고는 `failed`로도, 미검증 결과(`pipeline.outcome.unverified`)로도 세지 않으며 대시보드에 "실패 보고됨 · 종료 미확인"으로 표시합니다. 같은 오류라도 위 두 실패 행 중 하나가 성립하면 그 poll에서 `failed`로 정산합니다. 보고된 실패의 reason은 실패를 보고하지 않는 관측이나 정산이 오면 지워집니다.

구 트리가 쓴 `completed_unverified`·held·executionTerminal false 행은 읽기만으로 바뀌지 않습니다. 다음 정상 `poll`이 이 표로 다시 판정하며, 확정에는 여전히 위 증거가 필요합니다.

### create 거절의 분류

`gjc_coordinator_start_session` 거절(`tool_refused:<이유>`)은 이유 코드가 증명하는 것으로만 분류합니다(`src/rpc.ts` `CREATE_REFUSAL_CLASSES`, 목록에 없는 코드는 기본 `unknown`).

| 이유 코드 | 분류 | 결과 |
|---|---|---|
| `spawn_failed` | `failed_before_effect`: 세션이 만들어지지 않았음 | create claim에 거절 receipt, phase `failed`(executionTerminal, 검증 불가), reason `tool_refused:spawn_failed`, 예약 해제 1회, `create_refused` 감사(진단 `condition:create_refused_before_effect`). 겹친 start가 그 사이 `blocked_unknown`으로 기록했다면 같은 트랜잭션에서 `unknown_reconciled`(`blocked_unknown` → `failed`, cause `create_refused_before_effect`)도 남김 |
| `broker_compensation_unobserved` | `unknown`: 세션 생성 후 보상 close 여부를 모름 | 기존대로 `blocked_unknown`, 예약 유지, 재전송 없음 |
| 그 밖, 이유 없는 `tool_refused`, 응답 본문이 `ok:false`+같은 code가 아니거나 세션 ID가 있는 거절 | `unknown` | 위와 같음 |

작업공간은 지우지 않습니다(보관·정리 경로가 담당). `queue reconsider`는 create 거절로 `failed`가 된 start 뒤에 `blocked_unknown`과 같이 그 회차를 멈춥니다. 같은 노드가 모든 create를 거절해도 회차마다 한 작업만 실패하고 나머지 후보는 `queued`로 남습니다.

### 검증 요청 충돌과 소유자 없는 검증 claim

같은 attempt의 보존된 검증 증거(테스트 receipt, 캐시된 결과의 tests, result-test receipt)는 불변이므로 다른 ARGV 요청(`VERIFICATION_CONFLICT`)은 다시 시도해도 성공할 수 없습니다. 첫 충돌에 `task.verification`(`state:"conflict"`, 요청·보존 ARGV digest, count, 첫/마지막 시각)과 `verification_conflict` 감사(`final:true`)를 남기고, 검증 대기(`completed_unverified`) 작업의 비어 있는 reason을 `verification_conflict`로 둡니다. count와 첫 시각은 그 attempt에 기록된 모든 충돌 요청(반복 포함)을 셉니다. 이미 기록된 요청(attempt당 서로 다른 요청 ARGV digest 최대 8개, `recordedArgvDigests`)의 반복은 가장 최근 요청이 아니어도 count만 올리며 첫 시각을 바꾸지 않고 감사를 더 쓰지 않습니다. 기록하지 않는 경우(보관된 작업, 요청 ARGV가 보존된 증거 자체인 충돌(예: 노드 검증 응답의 ARGV가 다름), 8개를 넘는 새 요청)에는 아무것도 바꾸지 않고 `result_validation_rejected`만 남깁니다. 성공한 검증은 이 reason을 지웁니다.

verify-test/result-test claim은 소유자 lease(owner, pid, host, 만료 = claim + 24시간 `VERIFIER_OWNER_BOUND_MS`)를 가집니다. receipt 없는 claim의 소유자가 확실히 없으면(lease 만료, 같은 호스트의 종료된 pid, 같은 프로세스의 끝난 호출, lease 없는 구 claim은 claim 후 24시간) `task.verification`(`state:"owner_gone"`)·reason `verification_outcome_unknown`·`verification_owner_gone` 감사를 한 번 남깁니다. 테스트는 다시 실행하지 않습니다. claim한 프로세스가 없어져도 승인된 테스트 프로세스는 계속 실행되며 작업공간에 쓸 수 있으므로, receipt 없는 verify-test가 있는 작업의 `result TASK_ID`는 계속 `TEST_UNKNOWN`으로 거절합니다(결과 manifest는 불변이므로 테스트가 쓰는 중인 작업공간을 회수해 고정하지 않습니다). 살아 있는 소유자의 claim은 `TEST_UNKNOWN`으로 거절합니다. 소유자가 없다고 판정된 바로 그 claim의 receipt가 나중에 기록되거나(`recordVerification`, `recordOperationReceipt`) 그 claim이 미전송으로 해제되면(`releaseUnsentClaim`) 소유자가 실제로 살아 있었던 것이므로 그 `owner_gone` 기록과 reason `verification_outcome_unknown`을 지웁니다(다른 reason은 그대로).

### receipts는 시점 기록입니다

`receipts` 테이블 행은 그것을 만든 관측의 시점 기록이며 현재 상태의 투영이 아닙니다. Fleet는 이를 event_id 중복 제거에만 읽고, 검증·보관·late receipt 기록은 행을 추가하거나 고치지 않습니다. 따라서 마지막 receipt 행이 phase와 다른 것은 정상입니다(예: 검증 성공 작업의 마지막 행은 `completed_unverified`). 현재 상태는 task의 `phase`·`held`와 `core.executionOutcome(task)`(관측 없음 null, 정산 증거 없음 `unsettled`, 검증됨 `verified`, 그 밖 정산된 `result.status`)입니다. `tasks` 마지막 열, `watch`의 `resultStatus`, 대시보드 작업의 `outcome`이 이 값을 씁니다. receipts로 정산하는 외부 도구는 task 행을 읽어야 합니다.

### 레인 진행 감시: 멈춘 세션과 끝났지만 관측되지 않은 세션

`poll`, `watch`(단일·`--all-active`), `run --wait`(시작한 작업의 watch), `queue reconsider`는 기존 관측에 더해 `active`·`blocked_unknown` 작업의 GJC 세션 transcript(`<agentDir>/sessions/*/*_<sessionId>.jsonl`)를 노드에서 읽습니다. 노드마다 등록된 전송 경로(ssh 노드는 같은 목적지, 로컬 노드는 이 호스트)로 읽기 전용 명령 한 번(최대 64세션, ssh로 닿는 Windows 노드는 cmd.exe 명령줄 한계 8191자 안에 들도록 원격 명령 8000자 이하가 되는 세션 수까지(현재 스크립트로 12), 나머지는 다음 갱신에서, POSIX `sh` 20초·Windows PowerShell 60초 기한, stdout·stderr 각 64 KiB 상한)만 실행하며 gjc를 실행하지 않으므로 세션에 붙거나 프롬프트를 보내거나 broker를 시작하지 않습니다. 읽는 것은 파일 수정 시각, 노드 시각, 마지막 항목의 type/role/stopReason, 끝나지 않은 병렬 도구 호출 수, 읽기 창의 마지막 메시지 줄이 assistant일 때 그 stopReason뿐이며 내용은 읽지 않습니다. 작업마다 60초에 한 번만 읽습니다(저장된 `progress.observedAt` 기준, 여러 호출자가 공유). 노드 읽기는 노드마다 병렬이며 각 호출은 그 읽기를 기다리므로, 닿지 않거나 응답하지 않는 노드가 하나 있으면 `poll`, `watch`·`run --wait`의 각 갱신, `queue reconsider`(작업을 하나도 시작하지 않은 실행 포함)가 최악으로 그 기한만큼(POSIX 노드 20초, Windows 노드 60초) 더 걸립니다.

결과는 작업의 `progress` 기록(verdict `progressing`·`stalled_model`·`stalled_tool`·`finished_unobserved`·`unknown`, lastProgressAt, lastEntryKind, observedAt, idleSeconds, 진단)입니다. 모델 대기 8분(`--stall-model-seconds`, 기본 480), 도구 실행 40분(`--stall-tool-seconds`, 기본 2400)을 **초과**해 transcript가 쓰이지 않으면 멈춤입니다. 정확히 한계값이면 진행 중입니다. 나이는 노드 시각 기준이라 허브·노드 시계 차이와 무관합니다. 멈춤 에피소드가 시작될 때 `progress_stalled`, 회복 뒤 1시간 안에 다시 멈추지 않았을 때 `progress_recovered`(회복 시각 `recoveredAt`, 합친 재멈춤 수 `coalesced`) 감사 이벤트를 한 번 남깁니다. 회복 뒤 1시간 안에 다시 멈추면 같은 에피소드로 합치고 감사하지 않습니다. 끝난 assistant 줄 뒤에 메시지가 아닌 항목(`model_change`, `custom` 등)만 있어도 끝난 턴(`finished_unobserved`)입니다. `active` 작업의 `finished_unobserved`는 `watch`(단일·`--all-active`)와 `run --wait`에서 같은 transcript 상태마다 한 번(5분 후 재시도) 일반 관용 관측(`inspect`)을 즉시 실행합니다. 그 관측은 그 watch가 아직 지켜보는 작업에만 실행하며, 연속 읽기 실패로 그 watch가 이미 멈춘(5) 작업은 `--all-active`에서도 읽고 표시만 할 뿐 다시 관측하지 않습니다. `poll`과 `queue reconsider`의 갱신은 감지만 하고 관측하지 않으며, `blocked_unknown` 작업은 읽고 표시만 할 뿐 어떤 갱신도 관측(재시도 포함)하지 않습니다. 읽기 창(마지막 64줄)에 열린 병렬 도구 호출 수를 정할 줄(assistant·user 메시지 또는 세션 헤더)이 없으면 도구가 아직 돌 수 있으므로 도구 한계를 적용하고 `pendingToolsUnknown: true`를 남깁니다. 허브 시계가 되돌아가도(저장된 읽기 발행 시각이 새 읽기보다 노드 읽기 기한+120초 넘게 미래) 새 읽기로 기록을 갱신하고, 미래 시각 기록도 60초 간격 제한을 받습니다. 저장된 읽기 발행 시각이 허브 시각보다 그 허용치 이내로 미래이면 새 읽기가 버려지므로 허브 시각이 그 시각을 지날 때까지 다시 읽지 않습니다. 표시는 작업이 `active`·`blocked_unknown`인 동안만입니다: `tasks --compact`(표시 대상일 때만 7번째 열 `STALLED_MODEL:<초>s`·`STALLED_TOOL:<초>s`·`FINISHED_UNOBSERVED`), `show`·`tasks`의 `progress`, `observability`의 `progress`(기록이 있을 때만)와 경고, 대시보드 상태 JSON의 `progress` 필드입니다. Fleet은 감지와 운영자 안내만 하며 세션을 종료·닫기·재전송·재배정하지 않습니다. 보존: 작업 행의 `progress` 기록은 작업마다 하나(덮어쓰기, 약 1.1 KB 이하)이며 작업이 종료 상태(`succeeded`·`failed`·`cancelled`·`archived` 또는 실행 종료)가 되면 지웁니다. `progress_stalled`·`progress_recovered` 감사 이벤트는 감사 표가 추가 전용이라 지워지지 않습니다. 멈춤·회복 한 쌍은 한계값과 무관하게 (1시간+읽기 간격)에 최대 한 번이라 최악은 작업당 하루 48건 미만이며, 계속 멈춰 있거나 회복 뒤 1시간 안에 다시 멈추기를 반복하는 세션은 에피소드 하나(최대 2건)입니다.

### 불명·실패 작업을 활성 화면에서 보관 이력으로 이동

`bun src/cli.ts --db /absolute/own/fleet.sqlite task archive TASK_ID [--notes /absolute/notes.json]`은 `blocked_unknown`, `cancel_unknown`, `failed`와, 노드가 아무것도 실행하지 않았음을 입증한(`before_send`) 준비 거부가 현재 시도에 단독으로(그 시도를 시작한 `run`의 receipt 없는 `operator-run` claim만 함께 허용) 남아 보류 중인 `dispatching` 작업만 `archived`로 전환합니다. 후자는 그 거부의 운영자 해제 경로이며, 거부된 claim은 재전송되지 않고 보관 후에는 preflight도 보내지 않습니다. 실행을 취소하거나 세션을 종료하지 않습니다. 작업·결과·작업 의도·감사 기록을 삭제하지 않고 `archivedFrom`에 원래 상태·사유·결과를 보존하며, 보유 예약만 해제합니다. 활성 목록과 파이프라인 집계에서는 빠지고 대시보드의 접힌 보관 이력에서 확인할 수 있습니다.

API는 `await new Fleet(store).archive(id, {notes?, operatorOverride?, noSessionConfirmation?}, actor = "operator")`입니다. Fleet가 보관 시점에 작업의 기록된 `nodeSnapshot.sdkTransport`로 `sdk session list --scope all --json`을 직접 조회하며 로컬·SSH 원격 broker 자동시작을 차단합니다. 노드 레지스트리의 현재 transport로 대체하지 않습니다. 제출한 JSON·시각·목록은 조회 권한 증거가 아니며 notes는 감사용 주석일 뿐입니다. `store.archive` 직접 호출에는 Fleet 내부 일회용 권한이 필요하므로 공개 증거 JSON은 거절됩니다. 성공한 전체 broker 목록, 명시적인 live/locator, Fleet 측 조회 시작 시각 기준 5분 이내를 요구합니다. 살아 있는 원래 sessionId나 작업/시도 ID locator가 있으면 거절합니다. 감사 이벤트는 노드 ID, 실제 명령, 원본 응답 SHA256, Fleet 시각, actor, 주석과 예외 사유를 보존합니다. 같은 요청·actor 재호출은 재조회하지만 중복 이벤트를 만들지 않습니다. 조회는 15초 timeout, stdout 8 MiB와 stderr 1 MiB 상한을 초과하면 거절합니다.

퇴역 노드에 sessionId/create receipt도 없으면 `node_retired`만으로 충분하지 않습니다. 별도로 `--no-session-confirmation never_started --no-session-reason '미생성 확인 근거'` 또는 `--no-session-confirmation create_outcome_unknown_operator_confirmed --no-session-reason '생성 결과 불명 확인 근거'`가 필요합니다. API의 `noSessionConfirmation`은 `{kind, reason}` 형태이며 두 사유를 모두 감사 이력에 남깁니다.

sessionId도 create 결과 receipt도 없으면 `--operator-override never_started --reason '실행하지 않았음을 확인한 근거'` 또는 `--operator-override create_outcome_unknown_operator_confirmed --reason '생성 결과 불명에 대한 운영자 확인 근거'`를 명시해야 합니다. 등록 노드가 없으면 자동 허용하지 않으며 `--operator-override node_retired --reason '노드 퇴역 확인 근거'` 경로만 허용합니다. 이 퇴역 예외는 원격 조회가 불가능하다는 운영자 책임의 행정 판단이지 세션 부재의 기술적 증명이 아닙니다. 어떤 경로에서도 작업의 비어 있지 않은 원래 nodeId가 필수입니다. schema/user_version 2로 구 writer 재열기를 차단하고 archived phase 변경 trigger로 이미 열린 구 writer의 상태 복귀도 차단합니다. 구 schema 1 DB의 첫 쓰기 열기는 트랜잭션으로 metadata만 이관하며 기존 이력은 유지합니다. 신뢰 경계는 등록된 SDK 실행 파일/SSH와 운영자 권한이며 악의적인 transport 자체나 DB 직접 변조는 방어 대상이 아닙니다.

### 검증되지 않은 완료 작업의 운영자 처분 (`task dispose`)

`completed_unverified`(실행 종료가 확정된 것)에는 지금까지 `result TASK_ID ARGV.json`(노드에서 결과를 다시 수집하고 운영자 명령이 통과하면 succeeded) 말고 닫는 경로가 없었습니다. `task dispose`는 그 대신 **운영자 기록**을 남기고 작업을 기존 종결 상태 `archived`로 옮깁니다. Fleet 검증이 아니며 작업을 succeeded로 만들지 않습니다.

```sh
bun src/cli.ts task dispose TASK_ID --as deployed --commit SHA --reason TEXT
bun src/cli.ts task dispose TASK_ID --as superseded --by OTHER_TASK_ID --reason TEXT
bun src/cli.ts task dispose TASK_ID --as review-recorded --subject TEXT --verdict clean|not-clean --reason TEXT
bun src/cli.ts task dispose TASK_ID --as discarded --reason TEXT
#   각 형태에 [--node-retired REASON] [--actor NAME] [--dry-run]
bun src/cli.ts task dispose --batch ITEMS.json [--actor NAME] [--dry-run]
bun src/cli.ts tasks --disposition deployed[,superseded,review-recorded,discarded] [--compact]
```

- `deployed`는 운영자가 "이 작업은 커밋 SHA로 반영됐다"고 **진술한 기록**입니다. Fleet는 코드 저장소를 볼 수 없으므로 커밋(7-40자리 16진수, 소문자로 저장)을 기록만 하고 검증하지 않습니다. `superseded`의 `--by`는 존재하는 다른 작업이어야 하며(상태 무관) 대체 관계가 순환하면 거절합니다. `review-recorded`는 배포할 것이 없는 검토 판정, `discarded`는 리허설 등 미검증 폐기입니다. 모든 기록에 고정 문구 `statement`(예: "Operator record: ... Not succeeded.")와 `verifiedByFleet: false`가 붙고 `show`, `tasks`(JSON의 `disposition`, `--compact`의 추가 마지막 열 `disposed=KIND...(operator-record,not-verified)`), 대시보드 보관 이력("배포됨으로 기록 · 운영자 기록, Fleet 미검증" 등)이 같은 뜻으로 표시합니다.
- 기존 archive 경로를 그대로 씁니다. `archivedFrom`에 원래 phase·사유·결과 참조(settlement 포함)를 보존하고, archive와 똑같이 작업의 기록된 SDK transport로 읽기 전용 `sdk session list --scope all --json`(broker 자동시작 차단)을 한 번 조회해 archive와 **같은 코드**로 검사합니다. 원래 세션이 살아 있으면(idle 포함, idle 세션은 먼저 `return`으로 반환) `ARCHIVE_LIVE_SESSION`, 목록이 불완전하면 `ARCHIVE_EVIDENCE`, 진행 중인 `run` lease는 `ARCHIVE_IN_PROGRESS`로 거절합니다. 처분은 예약을 절대 해제하지 않고 예약 해제를 위해 세션 목록을 판단하지도 않습니다. 아직 예약을 잡고 있는 작업(예: deferTerminalRelease 허브의 반환 대기)은 목록과 `--node-retired` 여부와 관계없이 노드 조회 전에 `DISPOSE_RESOURCE_UNPROVEN`으로 거절하고 예약은 기존 resource return 규칙대로 그대로 남습니다. 먼저 `return TASK_ID`(세션이 사라졌음을 증명)나 감사되는 `return-override TASK_ID JSON`으로 예약을 반환한 뒤 처분합니다. 실행 종료가 확정되지 않은 `completed_unverified`는 슬롯을 계속 잡으므로 `DISPOSE_NOT_TERMINAL`, 해당 노드에 resource-return pass가 진행 중이면 `DISPOSE_RETURN_IN_PROGRESS`, 다른 phase는 `DISPOSE_PHASE`로 노드 조회 전에 거절합니다. 등록에서 제거된 노드의 작업은 `--node-retired REASON`(archive의 `node_retired` 예외와 같은 운영자 행정 판단)이 필요합니다.
- 결과 본문은 읽지도, 다시 수집하지도, 다시 쓰지도, externalise하거나 지우지도 않습니다. 처분이 커밋될 때 이미 진행 중이던 `result`/`result --test`는 쓰기 단계(`saveResult`, 검증 receipt, `verify-test`/`result-test` claim과 receipt, `verifyResult`)에서 `ARCHIVED_TASK`로 거절되어 `refused`로 기록되고 종료 코드는 0이 아니며, 처분된 row에는 아무것도 쓰지 않습니다(노드에서 이미 실행된 수집·검증 명령은 되돌리지 않고 그 출력도 보존하지 않습니다). row에 저장된 결과(inline manifest 또는 externalised 참조)는 바이트 그대로 옮겨지며 blob은 열지 않습니다. 저장 row가 canonical 형식이 아니면 다시 쓰지 않고 `DISPOSE_ROW_FORM`으로 거절합니다. 그래서 result store switch가 켜진 v2 DB에서도 externalised 쓰기, ladder 단계, `user_version` 변경이 일어나지 않습니다(처분 없이 archive된 작업은 `migrate results`가 옮기지 않지만, 처분된 작업의 inline 결과는 처분 전과 똑같이 명시적 `migrate results --apply`의 대상입니다).
- 같은 actor의 같은 요청 재실행은 노드를 다시 조회하지 않고 `already_disposed`를 돌려주며 아무것도 쓰지 않습니다. 다른 처분·사유·actor, 또는 처분 없이 archive된 작업은 `DISPOSE_CONFLICT`로 거절하고 덮어쓰지 않습니다. 처분된 작업에 대한 `task archive`는 `ARCHIVE_CONFLICT`입니다. 감사 이력에는 `archived` 이벤트 하나에 `disposition`(종류·필드·actor·시각·요청 digest)이 남습니다. Store 단계의 거절은 다른 Store 거절처럼 `refused`(Store.transaction/record 진단)로 남습니다. 단 `task archive`와 같이 Store transaction 전에 Fleet에서 나는 거절(`DISPOSE_INPUT`, `TASK_NOT_FOUND`, `ARCHIVE_NODE` 등록 검사, 세션 조회 실패 `ARCHIVE_TRANSPORT`/`ARCHIVE_OUTPUT_LIMIT`/`ARCHIVE_QUERY`와 해석할 수 없는 목록)은 기록되지 않고 명령 오류(batch에서는 항목의 `code`)로만 보고됩니다. `--dry-run`은 거절을 포함해 아무것도 쓰지 않고 수행될 내용을 출력합니다.
- `--batch`는 `[{"taskId","as","reason","commit"|"by"|"subject"+"verdict","nodeRetired"?}]`(최대 500개, CLI 플래그와 같은 이름) 목록입니다. 형식 오류나 중복 taskId 같은 사용법 오류가 하나라도 있으면 아무것도 적용하지 않고 종료 1입니다. 그 외에는 항목마다 독립적으로 적용하고 `{ok,dryRun,total,refused,items:[{ok,taskId,outcome,code?,message?}]}`를 출력하며, 거절된 항목이 있어도 나머지를 계속하고 전부 성공일 때만 0을 반환합니다.
- 처분된 작업은 archived이므로 같은 caller/key의 `run`/`run --wait`는 보관 작업과 똑같이 4(`failed`)로 보고만 하고 다시 시작하지 않으며, `watch --all-active`는 관측하지 않습니다.
- API: `await fleet.dispose(id, {kind, reason, commit?|supersededBy?|subject?+verdict?, nodeRetired?}, actor = "operator", {dryRun?})`, `await fleet.disposeBatch(items, actor, {dryRun?})`.

```sh
gjc --version
gjc sdk diagnostics broker --json --timeout-ms 3000
GJC_SDK_BROKER_AUTOSTART=0 gjc sdk session list --scope all --attach-only --agent-dir /absolute/actual-agent-directory --json
gjc mcp-serve coordinator --check --json --attach-only
```

catalog 성공은 모델이나 실제 실행 준비 완료를 뜻하지 않습니다. 진단의 `absent`는 그 호출이 선택한 agent 디렉터리에만 해당하며, `unsupported`는 진단 기능 미지원이지 Broker 부재가 아닙니다. 실제 agent 디렉터리의 공개 session list가 `source:broker`로 성공하면 해당 Broker 도달은 확인되지만 모델 준비·작업 성공은 별도 검증입니다. `bun scripts/live-check.ts --agent-dir /absolute/actual-agent-directory`로 독립적인 조회를 기록할 수 있습니다. SSH는 기존 별칭과 `--ssh-shell posix|cmd`를 명시합니다. 이 모듈은 Broker를 자동 시작하거나 기존 서비스를 재시작하지 않습니다.

## 명시적 로컬 노드 등록

자신이 허용한 저장소와 전용 작업공간만 설정합니다. 소스 저장소에는 정확한 커밋이 이미 있어야 합니다. 모듈 자체의 빈 Git 저장소에 커밋할 필요는 없습니다.

```sh
mkdir -p .local
bun scripts/local-node.ts sample /absolute/repository /absolute/fleet-workspaces local --agent-dir /absolute/actual-agent-directory --model-profile approved-profile > .local/node.json
```

기본 출력은 비활성·준비 미확인입니다. 기존 Broker/모델/공개 계약의 준비를 직접 확인한 노드에만 `--attest-ready`를 붙여 설정을 생성하세요. 이는 운영자의 명시적 준비 선언이지 자동 health-check 성공 증거가 아닙니다. 특정 모델이 필수라면 노드의 `models` 목록과 작업의 `required.model`을 명시합니다. 비밀은 설정에 넣지 말고 노드의 기존 자격증명 경계를 유지하세요.

```sh
bun src/cli.ts node add .local/node.json
bun src/cli.ts node list
bun src/cli.ts node enable local
bun src/cli.ts node drain local
```

`enable`은 준비 미확인을 준비 완료로 바꾸지 않습니다. drain/disable은 신규 예약을 막고, 이미 예약됐지만 아직 보내지 않은 작업의 새 전송(preflight/prepare의 source·input package, session 생성, prompt)도 전송 시점에 `NODE_NOT_ADMISSIBLE`로 거절합니다(아무것도 보내거나 claim하지 않고 예약은 held로 유지, 다시 enable하면 같은 attempt로 이어서 시작). 시작된 실행의 관찰·답변·취소·결과 수집은 막지 않으며 기존 실행을 이동·취소하지 않습니다. 그 작업의 전송이 쓰는 route(id/os/arch/transport/workspaceTransport/workspaceRoot, 그 작업 저장소의 `roots[repoId]`, snapshot에 있을 때만 sdkTransport)가 예약 snapshot과 달라져도 같은 코드로 거절합니다. 다른 저장소 root 추가·변경이나 snapshot에 없던 sdkTransport 추가는 거절 사유가 아닙니다. 이 route 변경 거절은 enable/disable로 풀리지 않고, 그 route를 정확히 되돌리거나 작업을 archive할 때까지 유지됩니다. 신규 실행 admission은 실측 resource headroom으로 결정하며 전체/노드 concurrency cap은 metadata만 보존하고 강제하지 않습니다. `--db`와 `--cap`은 모든 명령에 같은 값으로 사용해야 합니다.

작업 JSON 예시(커밋 값은 실제 저장소의 전체 SHA로 입력):

```json
{
  "schemaVersion": 1,
  "key": "my-task-1",
  "caller": "operator",
  "repoId": "sample",
  "baseCommit": "0000000000000000000000000000000000000000",
  "prompt": "이 작업공간 안에서만 요청된 변경과 테스트를 수행하세요. 설치, 커밋, push, 배포는 하지 마세요.",
  "required": {"os": "darwin", "operations": ["coordinator.prompt"]},
  "preferences": ["local"]
}
```

위 0 값은 실행 가능한 커밋이 아니라 입력 형식 예시입니다. 실제 커밋이 없으면 작업공간 준비가 거절됩니다. branch/latest나 dirty 디렉터리 전체 복사를 입력으로 사용하지 않습니다.

```sh
bun src/cli.ts --local-node-id local submit .local/task.json
bun src/cli.ts --local-node-id local start TASK_ID
bun src/cli.ts --local-node-id local queue reconsider 10
bun src/cli.ts show TASK_ID [--reviews]
bun src/cli.ts poll TASK_ID
bun src/cli.ts events TASK_ID
bun src/cli.ts --local-node-id local result TASK_ID .local/test-argv.json
bun src/cli.ts return TASK_ID
bun src/cli.ts return-override TASK_ID .local/approval.json
bun src/cli.ts return-unblock NODE_ID .local/approval.json
```

`queue reconsider [LIMIT]` explicitly re-evaluates a snapshot of unattempted queued tasks (default 10, maximum 100). It measures resources again for each candidate, repeats submit's readiness checks and resource admission, and starts only reservations won by this caller. Missing/stale samples fail closed; `--resources` is subject to the same freshness checks. Task IDs, request keys and input digests are retained. Every selection is audited (a rejection whose verdict-deciding reasons equal the task's recorded rejection is counted on the task instead of appending another row; see below), and the pass stops after a start returns `blocked_unknown` or settles `failed` by a create refusal. The library export is `reconsiderQueue(fleet, asyncSampleProvider, { localNodeId, limit })`; callers must supply fresh node samples, not a policy override. Repeated passes never replay existing attempts. Dashboard observation remains read-only: watching or refreshing a page does not authorize starting queued work.

### 대기열: 용량 대기와 배정 불가, 그리고 철회

노드를 찾지 못한 선택은 대기 작업에 작은 `placement` 기록을 남깁니다. 제외 사유마다 스스로 풀릴 수 있는 사유(transient: 자원 측정 없음·지연, CPU·메모리·디스크 여유 부족, 노드 건강, `draining`, `unreachable`, SDK/모델 미준비, 예전 슬롯 사유 등)와 운영자의 설정 변경으로만 풀리는 사유(structural: `repo_unavailable`, `manual_node_mismatch`, `disabled`, `os_mismatch`, `arch_mismatch`, `model_unavailable`, `model_profile_unavailable`, `operation_unavailable:*`, `probe_platform_mismatch`)를 `src/core.ts`의 표 하나(`PLACEMENT_REASON_CLASSES`)로 구분합니다. 표에 없는 새 사유는 transient로 취급하므로 실수로 배정 불가가 되지 않습니다. 노드 하나에 고정된 작업(`required.nodeId`)은 그 노드에 structural 사유가 있으면 다른 노드와 관계없이 `unplaceable`입니다. 고정되지 않은 작업은 제외된 모든 노드에 structural 사유가 하나 이상 있을 때만 `unplaceable`이고, 그 밖에는 `waiting`(용량 대기)입니다.

- 기록은 `{verdict, since, checkedAt, rejections, exclusionsDigest, nodes, blocking}`이며 `blocking`은 고정 노드를 먼저, 그다음 가까운 노드(structural 사유가 적은 순) 최대 8개와 노드당 사유 최대 8개만 둡니다. 스키마 변경이나 새 테이블은 없고(작업 row JSON의 새 필드, 이전 빌드는 무시), 작업이 배정되면 기록은 지워집니다.
- `show`, `tasks`(JSON의 `placement`, `summary`에 운영자 문구), `tasks --compact`(추가 열 `waiting="..."` 또는 `unplaceable="..."`), `queue reconsider` 출력이 두 상태를 구분하고 고정/가장 가까운 노드의 사유를 운영자 문구로 보여 줍니다(예: `unplaceable: ILULI does not serve repository fleet-consolidate; ...`). 프롬프트는 출력하지 않습니다. 대시보드 요약에는 `unplaceableTasks`가 따로 있고, 배정 불가 작업은 진행 중 목록이 아니라 "결과 / 상태 확인 작업" 묶음에 "배정 불가 · 운영자 조치 필요"로 표시되며 파이프라인 칩의 "대기" 수에서 빠집니다.
- 판정을 정하는 사유가 같으면 selection 감사 row를 새로 쓰지 않고 작업의 `rejections`와 `checkedAt`, 그리고 최신 전체 사유인 `blocking`만 갱신하며 `since`는 그대로입니다. 판정을 정하는 사유는 판정, 고정 노드, 그리고 노드마다 structural 사유가 있는 노드는 그 structural 사유만(preflight 묶음 사유 `<stage>:<code>+...`는 structural code만), 그 밖의 노드는 모든 사유입니다. 그래서 node-health gating이 켜진 상태에서 이미 structural로 제외된 다른 노드의 CPU·메모리·디스크 상태가 바뀌어도 row가 늘지 않고 "배정 불가 시작 시각"도 움직이지 않습니다. 판정을 정하는 사유가 바뀔 때마다 row 하나가 남습니다. 그래서 `observability`의 `admission/admission_rejected/no_eligible_node` 계수는 감사에 남은 거절 기록 수이며(같은 사유의 반복 거절은 1), 반복 횟수는 작업의 `placement.rejections`에 있습니다. 종료 코드 표는 바뀌지 않습니다(`run`은 계속 2 `queued`).
- `queue reconsider LIMIT`에서 배정 불가 작업은 대기 작업의 자리를 차지하지 않습니다. 대기 작업이 최대 LIMIT-1 자리(배정 불가 작업이 없으면 LIMIT 전부)를 대기열 순서로 쓰고, 남은 자리는 가장 오래전에 확인한 배정 불가 작업을 다시 확인합니다. pass가 예약 시도 없이 건너뛰는 작업(작업 단위 스위치가 꺼진 동안의 role 작업)은 다시 확인 대상에서 빠지므로 그 자리를 차지하지 않습니다. 그래서 LIMIT이 2 이상이면 운영자가 저장소를 추가하거나 노드를 다시 켠 뒤 그 작업은 스스로 배정됩니다. LIMIT 1에 두 종류가 모두 있으면 대기 작업을 고르므로, LIMIT 1은 대기 작업이 하나라도 있는 동안 배정 불가 작업을 다시 확인하지 않습니다. daemon의 읽기 전용 대기열 pass는 선택 감사를 쓰지 않으므로 바뀌지 않았습니다.

```sh
bun src/cli.ts queue withdraw TASK_ID --reason "ILULI는 fleet-consolidate를 제공하지 않음" [--actor NAME]
```

`queue withdraw`는 배정된 적이 없는 대기 작업(시도 ID·노드 스냅샷·세션·작업공간·예약·operation row가 모두 없고 노드에 아무것도 보내지 않은 작업)을 배정 불가든 용량 대기든 명령 하나로 거둬들입니다. 로컬 DB만 바꾸고 노드에는 연결하지 않습니다. 작업은 기존 종료 phase `archived`가 되며(`archivedFrom`에 `queued`와 사유 보존, 종료 코드 표에서는 4 `failed`), `withdrawal {actor, reason, at}`와 감사 `withdrawn` 한 줄이 남습니다. reason과 actor(기본 `operator`)는 각각 200자 이하입니다. 다시 실행하면 아무것도 쓰지 않고 `already_withdrawn`을 돌려줍니다. 한 번의 쓰기 transaction이라 동시에 들어온 reserve와 원자적으로 갈립니다: 먼저 철회된 작업은 배정되지 않고(`ARCHIVED_TASK`), 먼저 배정된 작업은 `WITHDRAW_ATTEMPTED`로 거절되어 지금처럼 `cancel`/`return`/`task archive` 경로가 맡습니다. daemon이 돌고 있어도 됩니다. 그 밖의 거절 코드는 `WITHDRAW_INPUT`(reason/actor 누락·초과), `WITHDRAW_PHASE`(대기 상태가 아님)이며 다른 Store 거절처럼 `refused`로 기록됩니다. `cancel ID`는 세션 abort/close 계약 그대로이고 바뀌지 않았습니다.

`test-argv.json`은 예를 들어 `["bun","test"]`처럼 직접 승인한 명령 배열입니다. shell 문자열로 실행하지 않습니다. 실행 종료가 입증되기 전에는 결과 테스트를 실행하지 않습니다. 결과에는 실제 argv, 종료 코드, 출력과 해시, 변경 파일 바이트와 해시, 패치가 포함됩니다. `not_run`은 테스트 성공이 아닙니다. 결과를 자동 적용하거나 실행하지 않습니다.

검증 명령 없이 이미 수집한 `not_run` 결과도 같은 `result TASK_ID ARGV.json` 또는 `fleet.result(id, argv)`로 명시적으로 검증할 수 있습니다. 원 manifest와 task/attempt는 바꾸지 않고, 원 artifact digest·workspace·session/turn·argv에 묶인 `result-test`를 영속적으로 한 번 claim합니다. 실행 전후 수집 바이트가 원 artifact와 일치해야 별도 검증 receipt를 보존하며, 반환 결과의 tests/status만 그 receipt로 구성합니다. 원 저장 manifest는 계속 불변입니다. 같은 명령의 후속 조회는 receipt를 재사용하고, 다른 명령이나 기존 불명 테스트의 재실행은 거절합니다. 원 작업공간이 사라지거나 바이트가 달라졌으면 이를 검증 성공으로 처리하지 않습니다. 실행 중 응답 손실·바이트 변경으로 receipt가 없으면 claim을 초기화하거나 다른 명령으로 우회하지 않습니다. 단, 검증 명령이 노드에 전달되지 않았음이 입증된 경우(helper가 작업공간 경로·식별 파일 검사에서 `before_send`로 거절했거나 helper 실행 자체가 실패, 또는 `result-test`에서 검증 명령 전 읽기 전용 collect/비교가 실패)에는 그 정확한 receipt 없는 `verify-test`/`result-test` claim만 해제(audit `operation_claim_released`)하므로, 일시적으로 사라진 작업공간 경로를 복구하면 운영자 조작 없이 같은 명령을 한 번 검증합니다. `stop`도 Coordinator 연결과 stop 도구 확인 후에만 claim합니다. **보고서 artifact의 `verified`는 명시한 명령의 receipt일 뿐, 독립 리뷰의 CLEAN 판정·모델 작업 성공·배포 승인이 아닙니다.**

`--local-node-id local`은 해당 노드가 이 CLI 프로세스와 같은 호스트라는 운영자의 명시적 선언입니다. OS/아키텍처가 같다는 이유만으로 로컬 실행을 허용하지 않습니다. 로컬 helper를 직접 사용할 때는 submit뿐 아니라 별도 프로세스의 start/result에도 같은 ID를 지정합니다. 원격 노드는 인증된 `workspaceTransport`를 설정하며, 로컬이라고 선언해 원격 경로를 허브에서 실행하지 마세요. 전송 helper는 `src/placement-preflight.ts NODE_CONFIG`의 읽기 전용 probe와 prepare/preflight/test/collect 요청을 모두 처리해야 합니다. `preflight`는 prepare가 첫 효과 전에 수행하는 검사만 실행하는 부작용 없는 요청으로, 요청·저장소 설정(checkout filter 등)·`baseCommit`의 커밋 트리만 읽고 소스 체크아웃의 작업 트리는 읽지 않습니다. 따라서 무시된 `node_modules`·심볼릭 링크·중첩/연결 체크아웃·대용량 무시 트리는 prepare 결과와 마찬가지로 preflight 결과에도 영향을 주지 않습니다. test/collect도 작업공간 디렉터리 자체와 식별 파일만 사전 확인하며, collect는 기존과 같이 자신이 읽는 경로에만 제외 규칙을 적용합니다. 이 요청은 입증된(`before_send`) 준비 거부가 보류 중인(`dispatching`, 작업공간 없음) 현재 시도에 남아 있을 때 다음 start 또는 run에서 재평가하는 데만 쓰입니다. 보관·해제·불명 상태 작업에는 보내지 않습니다. 내부 오류 상관 ID는 helper 코드 옆 `.node-errors.log`(gitignore 대상, 쓰기 불가 시 stderr)에 기록됩니다. 통과하면 감사 기록(`preparation_refusal_cleared`)과 함께 같은 예약에서 새 attempt로 진행하고, 결과가 unknown인 작업은 절대 재전송하지 않습니다. 재평가가 통과하지 못하면 시도는 보류된 채 작업 사유에 `preparation_refusal_retained:still_refused` 또는 `preparation_refusal_retained:unavailable`이 기록됩니다. `preflight`를 모르는 typed-refusal helper가 이를 `invalid_request`로 거절하면, 남아 있는 거부 자체가 `invalid_request`가 아닌 한 원인 지속이 아니라 `unavailable`(프로토콜 불일치)로 처리됩니다. 이전 helper의 `{"ok":false,"error":"node_operation_refused"}` 응답은 전송 실패가 아니라 `node_failed:refused:legacy_unspecified`(응답은 있었으나 아무것도 실행되지 않았다는 증거 없음, certainty unknown)로 처리되어 원래 시도가 보류됩니다. 실행 후 응답 직렬화 실패는 `executed_reply_failed`(unknown)이며 거부가 아닙니다. submit의 준비 진단은 실행·모델 성공 증거가 아니며, 예약하지 못하면 종료 코드 1과 대기 작업을 반환합니다.

`return`(`src/resource-return.ts`의 `returnResources`)은 종료·결과 보관이 입증된 작업의 세션 자원을 순차적으로(기본 250ms 간격, 최대 100개) 반환합니다. 반환 증거는 새로운 정확한 공개 `session.list`뿐입니다: 세션이 없거나, 기록된 원래 `endpointGeneration`/`endpointIncarnation`의 row가 `terminal:true`·`live:false`일 때만 반환으로 확정합니다. `live:false`만으로는 증거가 아닙니다. 원래 incarnation이 live면 dispatch **전에** 시도별 durable claim(`resource-return-close:N`)을 기록하고, 그 key와 원래 tuple 및 `ifIdle:true`로 공개 broker `session.close`를 단 한 번 호출한 뒤 새 listing으로 확인합니다. 응답 없는 claim은 절대 재전송하지 않습니다. `endpoint_stale`은 일시적 pre-send 실패에서도 나오므로 즉시 다시 조회합니다: 다른 incarnation이면 `not_ours`, 사라졌으면 반환 확정, 원래 incarnation이 그대로 보이면 `return_unknown`이며 이후 pass에서 같은 상한 안에서 새 claim을 할 수 있습니다. `busy`는 효과 전 거절이라 이후 pass에서만 최대 5회까지 다시 claim합니다. `operation_failed`+`lifecycle_legacy_history_ambiguous`(또는 진단 없이 `outcomeCertainty:"unknown"`인 `operation_failed`)는 효과 없는 결정적 거절로 보고 그 노드의 pass를 멈추고 `return_blocked_by_node`로 보고하며, 감사된 `return-unblock` 전까지 그 노드에는 close를 보내지 않습니다(읽기 전용 확인은 계속). 노드 block은 close claim과 같은 트랜잭션에서 검사합니다. 그 밖의 분류되지 않은 공개 거절은 재전송하지 않고 그 pass에서 해당 노드의 나머지 close를 중단합니다. 기존 `stop` claim은 재전송하지 않고 같은 새 증거로 정산합니다. 입증할 수 없는 예약(authority 부재, 재사용된 ID, 불명 close 결과, 막힌 노드, 도달 불가 노드)은 `return-override`(`{"operator","reason"}` 필수)로 해제할 수 있습니다. 이것은 반환이 아닙니다: close를 보내지 않고 새 listing을 한 번 조회하며, 그 listing이 세션 종료(→ `return` 사용), live이면서 idle이 아님(turn 실행 중일 수 있음), 또는 원래 incarnation이 live·idle인데 close를 시도한 적 없음(→ `return` 먼저)을 보이면 거부합니다. 운영자 신원·사유·조회 결과와 `observedGone:false`를 감사 기록하고 예약을 한 번만 해제하며, 상태는 `released_by_operator_unconfirmed`(CLI 종료 코드 3)로 보고합니다. `tasks`/`show`와 대시보드(작업·노드)는 이후 `return`의 새 listing이 세션 종료를 보일 때까지 "노드에서 실행 중일 수 있음"으로 표시하고, 그때 확인을 기록(재해제 없음)해 `returned`가 됩니다. 운영자 신원은 로컬 DB 쓰기 권한 위의 자기 신고 값이며 인가 통제가 아닙니다. 노드 lease는 wall-clock 기반의 pacing 표시일 뿐이며, 변경 배제는 시도별 SQLite claim과 broker의 incarnation 검사가 담당합니다. 만료된 lease는 다른 작업을 조회하지 않고 token CAS로 인수합니다. 호스트 프로세스 외 descendant 자원의 회수는 이 계약으로 입증되지 않습니다.

결과 보관(custody)은 모든 시도에서 close 전 필수이며 예외가 없습니다. `return`이 받는 시도는 기록된 turn(`turnId`)과 종료 확정이 있으므로 turn이 실행됐고, 노드 worktree에 아직 회수되지 않은 작업이 있을 수 있습니다(실패·deadline 초과로 끝난 turn도 마찬가지이며 `result`는 실패한 시도도 수집합니다). 완료 턴, 정확한 `failed` receipt, receipt-less 확정 두 종류, late receipt, receipt 증거가 없는 이전 버전 기록 모두 먼저 `result TASK_ID`로 보관해야 하고, claim과 확정 transaction도 manifest를 다시 요구합니다. 보관 없이 슬롯을 돌려받는 것은 turn이 실행되지 않았음이 입증된 경우뿐이며 이것은 `return`이 아니라 기존 `archive` 경로입니다(세션 없음 `never_started` 분류, 또는 보존된 before-send preparation 거절). 거절 보고(`state:"refused"`)는 기존 `reason` 값을 그대로 두고 전제조건별 안정 코드 `refusal`(`task_not_found`, `not_settled`, `custody_missing`, `custody_invalid`, `custody_binding_mismatch`, `authority_missing`, `ownership_missing`, `cancel_pending`, `unclassified`)을 추가하며, 작업 행을 읽은 경우에만(빈·잘못된·없는 ID는 보고만) 같은 코드와 분류된 진단을 `resource_return_refused` 감사 이벤트로 저장합니다. 그 작업에 같은 거절(같은 시도·세션·코드·진단)의 `resource_return_refused` 행이 하나라도 있으면, 사이에 audit 행이 몇 개 쌓였든, 다른 이벤트나 다른 거절이 있었든(거절이 번갈아 바뀌어도) 다시 저장하지 않습니다. 한 번의 `return` 호출에서 나온 거절은 모두 노드 처리 전에 하나의 쓰기 transaction으로 저장하므로, 다른 writer가 쓰기 잠금을 쥐고 있어도 호출당 busy 대기는 최대 한 번(busy_timeout 10초)이며 그 경우 저장 실패는 보고를 바꾸지 않고 telemetry로 한 번 셉니다. 같은 거절인지 보는 조회는 호출당 한 번 audit 테이블을 scan하며(audit에는 task 색인이 없음), 새 색인이나 다른 schema 객체를 만들지 않습니다(open은 schema를 바꾸지 않습니다). `resource_return_refused` 행은 대시보드의 작업 `lastEventAt`(총 소요 시간)을 움직이지 않지만, 작업 timeline과 `observability`의 최근 audit 100행 창에는 나타나므로 거절이 많은 `return` 한 번(최대 100행)이 그 창의 이전 이벤트를 밀어낼 수 있습니다.

### Explicit selected-output custody

`result TASK_ID [ARGV.json] --select RESULT.md --select selection.patch` (API:
`fleet.result(id, argv, ["RESULT.md", "selection.patch"])`) collects only exact relative
regular-file names. This is **selected custody, not full-workspace custody**. The node
branches before workspace diff/enumeration: unrelated large files, links and scratch
trees are not visited. The manifest has `custody: {kind: "selected", paths,
selectionDigest}`, a literal selected-path diff (not a whole-workspace diff), and the selected file bytes.
Export records retain that custody label. Without `--select`, full-workspace collection
is unchanged. Export's `--include`/`--require` remain post-collection filters, not custody selectors.

Submission can opt into the single automatic handoff with
`"autoCustody": {"paths": ["RESULT.md", "selection.patch"]}`. Sorted exact paths are validated and
bound in the immutable task input digest. The daemon collects only after a confirmed successful exact
runtime receipt with original exclusive session authority, using the existing selected-result path,
without a verifier. No field preserves the old operator-driven behavior. Unknown, failed, cancelled,
archived, live, unowned, receipt-less and approval-contract tasks cannot auto-collect. A durable shared
claim prevents concurrent/restarted uncertain collection; a missing manifest after a claim requires
operator investigation, never replay. Saved custody unblocks the existing resource-return path, not
approval, review dispatch, deployment or deletion. See [daemon custody and recovery](docs/daemon.md).

The sorted selection is durably bound to the task's exact attempt before tests or node
collection. Every later `result` request must repeat the same selection, including after
a failed collection or process restart. A changed or absent selector is `RESULT_CONFLICT`;
it never silently returns a broader/narrower cached manifest. Cached verification uses
the same selection before and after the explicit verifier; it does not attest to the
unselected workspace. Selected files must exist and satisfy the existing anchored
regular-file, link/reparse, excluded-path, 4 MiB/file, 16 MiB total and 1024-file limits.
Directories, globs, traversal, duplicate/case-alias selectors and missing/unsafe/oversized
files fail the entire request; there is no skip or fallback. Select a patch file explicitly
when a patch is a deliverable. This does not run a verifier unless ARGV is supplied.

### 운영자 명령: run, tasks 필터, watch --all-active

```sh
bun src/cli.ts --local-node-id local run .local/task.json [--wait]
bun src/cli.ts tasks [--phase P[,P]] [--node ID] [--key-prefix S] [--since ISO] [--disposition K[,K]] [--subject ID] [--compact]
bun src/cli.ts watch --all-active [--interval MS] [--max-polls N]
```

- `run`은 submit과 같은 검증·`local_node_not_registered` guard·준비 진단·실측 headroom admission(`--resources` 기록 샘플은 거절)을 거쳐 `start`를 한 번 수행합니다. 같은 caller/key로 다시 실행하면 durable 상태를 보고 **같은 작업**을 처리합니다. 예약 전 대기(queued) 작업은 새로 측정해 admission 후 시작하고, 예약됐지만 turn이 확인되지 않은 작업은 `Fleet.start`로 이어갑니다. prepare/create/prompt claim이 이미 있는데 결과가 기록되지 않았으면 재전송하지 않고 `blocked_unknown`으로 막습니다. 다른 입력(digest 변경)은 거절합니다. 시작은 `operator-run` claim의 소유 lease(owner·pid·host·만료, 시작 중 갱신)를 가진 실행만 수행합니다. 같은 key의 다른 `run`이 살아 있는 lease를 가지고 있으면 아무것도 보내지 않고 7을 반환하며, 그 실행의 진행 중 claim을 unknown으로 막지 않습니다. lease 소유 프로세스가 같은 호스트에서 이미 종료됐거나(pid 없음) lease가 만료됐으면(기본 60초) 복구 실행이 lease를 넘겨받아 `Fleet.start`로 이어가고, 결과가 기록되지 않은 claim은 재전송 없이 `blocked_unknown`으로 막습니다. `Fleet.start`가 반환한 뒤에는 오류로 끝나지 않고 durable 작업 상태로 종료 코드를 정하며, `operator-run` 감사 receipt는 시작을 소유한 실행이 기록된 turn과 함께 남깁니다. `run`의 prepare가 입증된(`before_send`) 노드 거부를 받으면 `start`와 똑같이 typed `node_refused:*` 오류(종료 코드 1)로 끝나고 시도는 보류된 거부로 남습니다(`tasks`/`show`의 `preparationRefusal`). 다음 `run`은 lease를 가진 채 `start`와 같은 경로로 부작용 없는 preflight만 보내고, 통과하면 같은 예약에서 새 attempt로 prepare합니다(거부 해제 트랜잭션이 `operator-run` claim과 lease를 새 attempt로 함께 옮기므로 그 사이 다른 `run`은 7을 받습니다). 통과하지 못하면 다시 1로 끝나고 사유에 `preparation_refusal_retained:*`가 남습니다.
- 종료 코드(`run`, `run --wait`, `watch --all-active` 공통)는 `src/operator-commands.ts`의 `exitCodes` 표 하나에서만 정의되며, CLI help와 아래 표는 그 표를 그대로 렌더링한 것입니다(테스트가 일치 여부와 각 행을 실제 CLI로 검증). 전역 옵션(`--db`, `--cap` 등)이 파싱된 뒤에는 오류(`--read-only` 거절, 사용법·입력·store 오류 포함)를 포함해 항상 마지막 stdout JSON 줄에 `exit`와 `outcome`이 있습니다. 전역 옵션 자체의 오류는 stderr JSON과 1만 반환합니다. 여러 작업을 관측하면 숫자 크기가 아니라 rank가 가장 낮은(가장 심각한) 코드를 반환하므로 unknown(3)은 다른 결과에 가려지지 않으며, watch는 마지막에 작업별 코드 요약 줄(`observation: summary`)을 출력합니다.

| exit | outcome | aggregation rank | meaning |
|---:|---|---:|---|
| 0 | `ok` | 9 | started and acknowledged (turn recorded); with --wait or watch: authoritatively settled successful execution (not artifact verification); watch --all-active also exits 0 with an empty summary when no task was active, because only tasks seen active are watched (an already blocked_unknown task is not in the summary and is never observed; while other tasks are watched it can get a display-only progress line) |
| 1 | `error` | - | usage, validation or unhandled error (JSON on stderr); once the global options parse, every error of run or watch --all-active (including --read-only refusal) also prints {ok:false,error,exit:1,outcome:"error"} as the last stdout line; a proven before_send node refusal of prepare is such an error with its typed node_refused code: the attempt stays held as a retained refusal (tasks/show preparationRefusal), and the next run, like start, re-checks it by side-effect-free preflight only (still refused or unavailable: error again, reason preparation_refusal_retained:*) or, once passed, prepares a fresh attempt |
| 2 | `queued` | 8 | queued: no eligible node with measured headroom |
| 3 | `blocked_unknown` | 1 | blocked_unknown: a dispatch or observation outcome is unknown; held, never replayed |
| 4 | `failed` | 3 | failed, cancelled or archived (terminal without success; an archived task is reported, never run or started again) |
| 5 | `unavailable` | 5 | observation failed twice in a row, or the watch poll limit was reached; nothing marked or released |
| 6 | `approval_required` | 4 | approval_required: operator action needed |
| 7 | `in_progress` | 7 | another live run holds this task's start lease; this run sent nothing |
| 8 | `cancel_unknown` | 2 | cancel_unknown: a cancellation outcome is unknown; held |
| 9 | `not_started` | 6 | reserved but not started: local dispatch is disabled (rollback), or the admitted node is not admissible now (disabled, draining, not ready or route changed); nothing was sent and the reservation stays held |

Aggregation over several tasks (most severe first): 3 > 8 > 4 > 6 > 5 > 9 > 7 > 2 > 0.

- `tasks`의 기본 출력은 기존과 같은 JSON 배열이며 필터는 이 JSON에도 적용됩니다. `--compact`를 붙일 때만 한 줄 요약(ID 앞 12자, phase, node, JSON escape한 key, 제출 후 초, 여섯 번째 열 실행 결과 `executionOutcome`; 처분된 작업은 일곱 번째 열에 처분 표지, 멈춤·미관측 종료로 표시된 작업은 그 뒤에 진행 표지)을 출력하고 prompt는 출력하지 않습니다. `--since`는 시간대가 있는 ISO 시각(제출 audit 시각 기준, 포함)이며 존재하지 않는 날짜·시각은 거절합니다. 값이 필요한 옵션은 항상 다음 인자를 값으로 사용하므로 `--`로 시작하는 key prefix도 필터할 수 있습니다. 필터는 `--read-only`에서도 동작합니다.
- `watch --all-active`는 쓰기 가능한 DB에서 한 번이라도 active로 본 모든 작업을 `poll`과 같은 `Fleet.inspect` 경로로 관측합니다. 다른 주체(strict `poll`·dashboard의 fence, cancel, 다른 watcher의 settlement)가 polling 사이에 active에서 내보낸 작업도 그 상태 줄과 코드로 보고합니다. 읽기 단계(연결, read_turn, 질문/승인 조회, 실행 receipt)의 실패나 미완료 질문 조회만 `observation: unavailable`로 보고할 뿐 작업을 unknown으로 표시하거나 해제하지 않으며, 그 읽기는 abandoned로 기록되어 동시에 실행된 strict poll의 실패 fence를 대체하지 않습니다. 세션/turn identity 불일치와 로컬 오류(원래 승인 channel·authority 부재, 승인 discovery의 session/binding 불일치 포함)는 strict poll과 같이 `blocked_unknown`으로 막습니다. CLI는 승인 backend를 등록하지 않으므로 승인 계약 작업은 이 경로로 3이 됩니다. 같은 작업이 연속 2회 실패하면 그 작업 관측을 멈추고 5를 반환합니다. 확인은 `poll TASK_ID`로 하세요. 상태 줄은 바뀔 때만 출력합니다. 기본값은 2000ms 간격·1800회이며 범위는 10..60000ms, 1..100000회입니다. `--all-active`는 watch 인자 어디에 와도 됩니다. 관측 시작 시 active 작업이 없으면 빈 요약(`tasks: {}`)과 0을 반환합니다. active로 본 적 없는 작업(예: 이미 `blocked_unknown`)은 보고하지 않으므로 상태 점검에는 `tasks --phase blocked_unknown,cancel_unknown`을 함께 사용하세요.
- Coordinator 호출 한도: 연결 handshake(initialize/tools/list)와 효과가 있는 호출은 노드의 `transport.timeoutMs`(5000..600000ms 정수, 생략하면 POSIX 30000ms·win32 120000ms, `nodeRpcTimeoutMs`)를 그대로 씁니다. 읽기 전용 관측 호출(`read_turn`, `list_questions`)만 `nodeObservationTimeoutMs` = max(그 값, OS 하한)으로 묶습니다. OS 하한은 win32 180000ms(실행 중 turn의 `read_turn`이 Windows 노드에서 37–53초, 이전 표본 28–62초), POSIX 30000ms입니다(기본값 POSIX 노드는 이전과 같고, `transport.timeoutMs`가 30000 미만인 POSIX 노드의 읽기는 30000으로 올라갑니다). 별도 설정 키는 없고, 관측 한도도 `transport.timeoutMs`로만 올립니다. `transport.timeoutMs`는 노드 identity(digest)의 일부입니다. `workspaceTransport`가 있는 원격 노드는 대상 host의 NODE_CONFIG에도 같은 값을 넣어야 placement probe가 통과하고(아니면 `workspace_transport_unverified`), 어느 쪽이든 그 키를 넣기 전에 대상 helper를 이 키를 아는 버전으로 먼저 올려야 합니다. 이 키를 모르는 이전 binary로 되돌리기 전에는 모든 노드 row에서 키를 빼고 `node add`로 다시 등록하세요(그 binary는 placement에서 모든 노드를 거절하고 그 노드의 갱신도 거절합니다). 한 연결에서 한도가 다른 요청은 겹치지 않습니다. 어느 한도가 끝나도 연결 전체가 실패하므로, 다른 한도의 요청이 진행 중이면 새 요청은 아무것도 쓰기 전에 `too_many_requests`(before_send)로 거절됩니다. Fleet의 호출은 순차라 이 경로에 닿지 않습니다. 관측 한도가 끝난 읽기는 strict poll에서 `blocked_unknown`(원 시도 유지), tolerant poll에서 `OBSERVATION_UNAVAILABLE`(작업 불변)이며, 어떤 전송도 다시 보내지 않습니다. clawhip `run`의 실행 deadline은 최대 120000ms라 win32 노드의 최악 시간(strict inspect = handshake 2×120초 + 읽기 2×180초 = 600초, start = 4×120초 = 480초)을 덮지 못합니다. 그때 clawhip은 Fleet가 아직 진행 중인 호출을 `unknown`(observation only, replay prohibited)으로 기록하고 다시 보내지 않으므로, 그런 노드의 결과는 `poll`/`watch`로 확인하세요.
- `archived`(`task archive`)는 종결 상태입니다. 같은 caller/key의 `run`/`run --wait`는 새 admission·예약·시작 없이 그 작업을 4로 보고하고, `watch --all-active`는 archived 작업을 관측하지 않으며, 관측 중이던 작업이 다른 주체에 의해 archived가 되면 그 상태 줄과 4로 보고합니다. `tasks --phase archived`로 필터할 수 있고 기본 `tasks` 출력은 기존처럼 archived를 포함합니다. archive는 살아 있는(만료 전) `operator-run` 시작 lease가 있는 작업을 `ARCHIVE_IN_PROGRESS`로 거절하고, archived 작업의 lease는 다시 잡거나 갱신하지 않으며, 늦게 실패한 관측 읽기도 archived 작업을 바꾸지 않습니다.
- steer 명령은 없습니다. 현재 공개 계약에 원래 turn CAS와 읽기 전용 결과 조회가 없어서 안전하게 구현할 수 없습니다. archived 작업을 포함해 어떤 작업에도 steer를 보내지 않습니다.

### 리뷰 대상 연결 (`subject`)

작업 입력에 `"subject": {"taskId": "IMPL_ID", "path": "fix.patch", "sha256": "HEX", "otherNode": true}`를 넣으면 이 작업이 다른 작업의 **저장된 결과**의 파일 하나를 대상으로 한다는 연결이 남습니다. 상태는 입력 그 자체입니다: 입력 digest에 묶이고 caller/key로 중복 제거되며, 표·열·schema 변경·migration은 없습니다. `taskId`는 Fleet 작업 ID, `path`는 수집 결과에 기록된 정규화된 상대 경로(절대·드라이브 경로, `\`, 제어 문자, 빈·`.`·`..` 구간 금지, 최대 4096바이트), `sha256`은 소문자 16진수 64자, `otherNode`는 boolean이며 그 밖의 키는 `INVALID_INPUT`입니다. `workUnit`과 함께 쓰면 스위치와 관계없이 `INVALID_INPUT`입니다.

- 새 작업의 `submit` 트랜잭션 안에서 대상 작업의 저장된 manifest(인라인 또는 externalised skeleton, blob은 열지 않음)와 비교합니다. 대상 없음 `SUBJECT_NOT_FOUND`, 저장된 결과 없음 `SUBJECT_NOT_COLLECTED`(제출이 수집을 일으키지 않으므로 먼저 `result`로 수집), 경로 없음·삭제된 항목·다른 SHA-256은 `SUBJECT_FILE_MISMATCH`, 입력의 caller/key가 대상 작업 자신을 가리키면 `SUBJECT_SELF`입니다. `otherNode:true`인데 `required.nodeId`가 대상 작업의 노드이면 영원히 배치될 수 없으므로 `SUBJECT_NODE_PINNED`로 바로 거절합니다. 같은 caller/key의 같은 입력 반복은 다시 검사하지 않고 같은 작업을 돌려줍니다.
- `otherNode:true`이면 `selectNode`가 대상 작업의 노드를 `subject_node` 사유로 제외하고 `selection` 감사에 남깁니다(`reserve`, `submit`/`run`의 preflight는 그 노드를 조사하지 않음, node-health gate). 다른 노드가 없으면 `no_eligible_node`로 대기합니다. 데몬은 `preflightPlacement`가 고른 노드만 `status.queue.admissible`에 게시하므로, 대상 작업의 노드만 측정된 경우 그 작업을 admissible로 게시하지 않고 그 노드를 조사하지도 않습니다(preflight `eligibility: subject_node`). 다만 데몬의 사전 필터는 이 사유를 보지 않으므로 그런 작업은 due pass마다 preflight된 뒤 연기됩니다(비용만, 연기 backoff로 제한).
- `show REVIEW_ID`는 `subject`(입력 값 + 대상 작업의 현재 `phase`, `nodeId`)를 보입니다. `show IMPL_ID --reviews`는 `reviews: [{taskId, phase, nodeId, path, sha256, resultDigest}]`(최근 제출 100개, 최신 순, 넘치면 `reviewsOmitted`; `resultDigest`는 `tasks`가 그 작업에 보이는 `resultManifest.digest`와 같고, 미수집이거나 `tasks`가 digest 대신 값을 보이는 falsy 결과이면 null)를 보입니다. 리뷰를 찾으려면 모든 작업 행의 JSON을 읽어야 하므로(색인은 schema 변경) `--reviews`가 없는 `show`는 리뷰를 찾지 않고 이전처럼 그 작업만 읽습니다. 연결이 없는 작업의 출력은 이전과 같습니다. `tasks --subject ID`는 대상이 ID인 작업만 보여 주며(개수 제한 없음) `--compact`, `--read-only`에서도 동작합니다.
- 대상 작업을 나중에 `task archive`나 `task dispose`해도 연결은 그대로 읽힙니다. 행은 지워지지 않고 입력은 바뀌지 않으므로 `show`의 `phase`만 `archived`로 바뀌고 `reviews`도 그대로입니다. 저장된 manifest는 보관 후에도 남으므로 보관된 작업을 대상으로 한 새 제출도 같은 검사를 거쳐 받아들입니다. 이 연결은 판정·검증이 아니고, 노드에 접속하지 않으며, 대상 파일 바이트를 리뷰 작업에 보내지도 않습니다.
- 이 트리가 쓴 DB는 schema가 같아 이전 트리에서도 열리고, 조회(`tasks`, `show`)는 입력의 `subject`를 그대로 보여 줍니다. 그러나 이전 트리는 `subject` 키를 모르므로 그런 작업의 `start`/`run`/preflight를 `INVALID_INPUT`(Unexpected field)으로 거절합니다. 그래서 **시작되지 않은 대기 `subject` 작업이 하나라도 있으면** 이전 트리의 `queue reconsider`는 그 작업의 preflight에서 통째로 실패하고(행 순서상 그 뒤의 대기 작업은 연결이 없어도 재검토되지 않음, 매 실행마다 반복), 데몬 queue pass도 같은 지점에서 그 pass를 중단합니다(`queue_pass_failed`).
- **롤백 전 단계:** 이 트리에서 `tasks --phase queued`의 JSON 중 `input.subject`가 있는 작업이 하나도 남지 않을 때까지 그 작업들을 시작시킵니다(`queue reconsider` 또는 `start TASK_ID`; 대상 노드 말고 배치될 노드가 없으면 다른 노드를 등록·활성화). 시작되지 않은 대기 작업을 없애는 명령은 없습니다: `task archive`는 배치된 failed/unknown 작업만(대기 작업은 `ARCHIVE_NODE`), `task dispose`는 `completed_unverified` 작업만 받습니다. 그런 작업이 남아 있으면 롤백하지 않습니다.

### 데몬: `daemon run` / `daemon status`

```bash
bun src/cli.ts --db .local/fleet.sqlite [--local-node-id ID] daemon run [--cycle-ms MS] [--lease-ms MS] [--queue-limit N] [--grace-ms MS]
bun src/cli.ts --db .local/fleet.sqlite --read-only daemon status   # 0 alive, 10 not running (운영 exit 표의 3=blocked_unknown과 겹치지 않음)
```

- DB 하나당 하나뿐인 주기 작업의 소유자입니다. 데몬이 돌면 다른 곳에서 polling할 필요가 없고, 데몬이 없어도 모든 명령은 기존과 똑같이 동작합니다.
- 한 cycle(기본 5초)은 결과 본문·prompt·관측 증거를 읽지 않는 metadata 전용 색인으로 다음 세 가지를 수행합니다.
  - (a) 대기 작업 재검토: 미시도 queued 작업을 새 측정과 읽기 전용 placement preflight(`queue reconsider`와 같은 것)로 다시 확인하고, 지금 admission 가능한 작업과 노드를 `status.queue.admissible`에 게시합니다. pass당 `--queue-limit`(기본 10) 이내입니다. **예약도 시작도 하지 않습니다**(예약은 시작이 뒤따라야 하고, 시작은 prompt 전송입니다). 작업은 `queued`로 남아 용량을 잡지 않으며, `queue reconsider`가 기존처럼 배치·시작합니다.
  - (b) 관측: 관측 가능한 모든 작업을 공정한 round-robin으로 기존 `poll` 경로(tolerant `Fleet.inspect`)를 통해 관측합니다. 작업당 동시에 1개, 노드당 in-flight 호출 1개(placement probe도 노드당 한 번에 하나)이며, 노드별 간격(win32 15초)과 실패 backoff를 둡니다. 이미 적용된 관측과 digest가 같은 관측은 receipt·감사 행을 쓰지 않습니다.
  - (c) 반환: 정착 후 규칙이 허용하는 경우에만 기존 `return`을 수행하고(attempt당 첫 idle-only close까지, close 뒤에는 결과와 무관하게 재목록 최대 3회), 그렇지 않으면 이유를 attempt·이유당 한 번 `daemon_note` 감사로 남깁니다.
- prompt·답변·archive·검증·결과 수집·재전송은 하지 않습니다.
- 단일 인스턴스는 기존 lease 표(`resource_return_leases`)의 `daemon:owner` 행으로 보장합니다.
  - 두 번째 데몬은 거절됩니다.
  - 같은 host에서 죽은 소유자의 lease는 즉시 인계되고, 그 밖의 소유자는 lease 만료와 quiet 기간 뒤에 인계됩니다.
  - 효과를 막는 fence는 lease가 아니라 durable claim이므로, 응답 없는 close는 인계 뒤에도 다시 보내지 않습니다.
- SIGTERM·SIGINT·SIGHUP을 받으면 in-flight 호출을 `--grace-ms`(기본 60초) 동안 기다린 뒤 lease 행을 지우고 0으로 종료합니다. Windows에서는 데몬 자신의 콘솔 Ctrl+C(SIGINT)만 graceful stop이며, 다른 프로세스가 보낸 signal은 즉시 종료(crash와 같음, lease 행은 만료까지 남음)입니다.
- 상태(alive, 마지막 cycle, 노드별 마지막 성공·backlog)는 `daemon status`, `observability`의 `daemon` 키(lease 행이 있을 때만), dashboard state의 `daemon`에 같은 값으로 나옵니다.
- launchd/systemd 예시와 확장 지점은 [docs/daemon.md](docs/daemon.md)를 참조하세요.

`stop`은 기존 단발 Coordinator stop(세션 ID만 전달)이며 incarnation fence가 없으므로 `return`을 사용하세요. 비동기 `cancel`은 새 버전의 배타적 소유 기록과, prompt 전 좁은 공개 SDK list로 확보한 원래 `SessionAuthority` (`sessionId`, `cwd`, 양의 safe integer `endpointGeneration`, 공개 opaque 64-hex `endpointIncarnation`)를 요구합니다. 기존 소유 기록을 사후 보강하지 않습니다. 현재 공개 tuple을 원본과 대조하고 durable intent를 먼저 기록한 뒤 owned terminal-abort를 호출하며, 이후 원본 tuple과 별도 durable close key로 선택된 SDK의 정상 `session.close`를 호출합니다. 원래 turn CAS 부재만으로 이 배타적 세션 경로를 미지원이라 하지 않습니다.

SDK facade의 유효한 `{ok:true,operation:"session.close",result:{sessionId}}`는 검토된 공개 구현에서 원래 host 종료와 endpoint/index retirement를 의미하며, 없는 `closed:true`를 만들어 요구하거나 기록하지 않습니다. 불명·거절 응답 뒤 retry/fallback은 없고 원래 key/target과 held 상태를 보존합니다. CLI cancel 요약에는 prompt/nodeSnapshot이 없습니다. **실제 cancel 인수는 아직 미완료입니다.** 새 두 증거에서는 소유 child 중단과 sentinel/workspace 보존은 확인했지만, 각각 Coordinator `active_turn` 거절과 SDK dispatch 전 `lifecycle_legacy_history_ambiguous` 거절로 모두 `cancel_unknown`/held입니다. 이전 close 응답 불명도 그대로이며, 이를 새 거절로 소급 설명하지 않습니다. metadata만 cancelled로 바꾸거나 광범위한 프로세스 종료를 하지 않습니다. 정확한 증거와 AC7 제한은 ACCEPTANCE.md를 참조하세요.

공개 SDK legacy predicate의 source-only 검토에서는 모든 history가 아니라, spawn anchor로 인정·제외되지 않고 무관한 `terminal_ok`/`terminal_error`로도 입증되지 않은 unkeyed latest row가 fence를 유지합니다. `terminal_uncertain` 또는 기록된 intended/result session ID가 없거나 대상과 일치하면 유지하며, keyed row와 다른 세션 ID의 terminal row는 제외할 수 있습니다. actor/namespace/cwd별 scan partition이나 공개 caller override/proof field는 확인되지 않았습니다. 실제 차단 row는 불명이며 corrupt row나 전체 history 차단으로 추정하지 않습니다. 이는 SDK close 우회법이나 private ledger 조회·attestation·정리 권한이 아닙니다. 세 cancel은 그대로 held입니다.

네 번째 Windows 실행 `87ee8166`은 SDK list 성공 후 실제 새 Coordinator state root로 create를 요청했으나 `broker_compensation_unobserved` wrapper와 반환 session/turn identity 부재만 관측했습니다. 세션 미생성이나 보상 close 실행의 증거는 아니며 Fleet는 prompt를 보내지 않았습니다. Windows는 held unknown, Mac sibling은 예약만 되었고 completed/overlap은 false입니다. 요청 전 SDK 도달, wrapper 오류, 이후 list timeout만 확립되며 branch·phase·cause는 불명입니다. bounded sanitized primary code/stage와 phase를 효과·retry 없이 전달하는 upstream 진단 seam이 필요합니다.

`f838`은 **NO-PROMPT SDK lifecycle만** 실제 검증했습니다. create와 같은 원래 CLI key·정확한 target lookup, fresh 공개 authority 대조 뒤 정상 exact-authority close가 성공했습니다. 실제 note는 endpoint close unreachable 후 durable identity process에 SIGTERM을 보냈다고 기록하고, 독립 row는 live false/terminal true/terminalUncertain false이며 원 PID도 gone입니다. 이는 SDK 전체 unavailable·모델 준비·Fleet AC·Coordinator 원인을 입증하지 않습니다. 다섯 번째 root의 remote Broker 143/process cleanup은 확인했지만 foreground driver/SSH는 1200초 timeout 후 실제 exit 미회수이며 driver 143으로 표시하지 않습니다.

여섯 번째 `2238da64`의 첫 private snapshot은 Windows cmd 길이 제한으로 **어떤 SDK/workspace/create/SEND intent 전** 실패했습니다. stdin 수정 뒤 명시적 ONCE pre-effect continuation은 같은 task/attempt/nonce/createKey/opRef를 유지했으며 SDK retry가 아닙니다. SDK list source:broker 후 단 한 번의 raw create가 `uncertain_after_send`/unknown, 같은 actor/key/exact-target lookup이 pending/`lifecycle_pending`을 반환했습니다. ID/authority는 반환되지 않았고 per-session checkpoint·SEND·모델·abort·close는 없었습니다. cwd에서 ID나 새 key를 추측하지 않고 새 original SDK unknown을 held로 보존합니다. 다섯 lifecycle 성공은 유지하지만 반복 가능한 모델 준비 증거는 아닙니다. 정확한 소유 재검증과 atomic no-overwrite control 뒤 여섯 번째 remote child와 **실제 foreground driver**는 143, 독립 processes empty로 확인됐습니다. 여섯 소유 Broker 모두 독립적으로 gone이나 `ownedSessionsSettled:false`, 모든 이전 unknown/세 cancel held, 다섯 foreground 미회수는 그대로입니다. 서로 다른 Mac/Windows clock의 순서는 추론하지 않습니다.

별도 resource7 `4246be88`에서 원 SDK6 actor/key/exact-target의 read-only lookup은 `terminal_uncertain`(found 아님, SID/authority 없음)이었으며 기존 target/unknown은 그대로입니다. 새 SDK case7은 birth를 효과 전에 저장하고 per-session checkpoint·fresh 원 authority 뒤 SEND를 단 한 번 수행해 실제 ACK, 정확한 native `terminal_ok`/present/end_turn/agent, 독립 atomic idle true와 실제 marker 파일 테스트 exit 0을 얻었습니다. **이제 direct SDK SEND/model 성공의 실제 증거는 있지만**, close 전 추가 global authority read가 10초 timeout이어서 그때 close는 시도하지 않았습니다. 별도 resource8에서 생성 전 정한 원 key/tuple로 처음 수행한 정상 close는 `endpoint_stale`/unknown이었습니다. tuple 대체·retry/fallback 없이 host retirement 미확인/held를 보존하며 native 결과 유효성은 별개입니다. 여덟 resource의 소유 process는 독립 gone/foreground 143(다섯 foreground만 timeout 미회수)이나 session settlement가 아닙니다.

source-only readiness budget은 R 기본10000ms/범위4000..60000, no-worktree CLI2R+1000(기본21000/최대121000)이며 mismatch/원인은 미입증입니다. 새 case7만 immediate/R60000, SDK6는 불변이고 create5465.92975ms는 기본 semantic8초 안이므로 성공을 R60000에 귀속하지 않습니다. `register_session`은 CURRENT namespace 기존 verifier 재등록이지 SDK bootstrap이 아닙니다. genuine workflow/ordinary answer, full Fleet/two-host/cancel 인수, root cause/version parity는 미입증이며 PAGE/RESULT·gate binding 한계와 G001 active0/1/unknown·세 cancel held를 유지합니다.

새 독립 normal SDK case9 `7163e1a4`는 SDK7 retry가 아니며 frozen46463e23/prepared node와 정확한 owner purpose로 실행됐습니다. readiness source:broker1.586초 뒤 R60000 target의 ONE create는 **122282.891375ms** 후 uncertain_after_send/unknown, 같은 원 actor/key/exact-target lookup은1.293초 pending/lifecycle_pending이었습니다. SID/authority/checkpoint/SEND/abort/close 없이 원 key/target 그대로 held입니다. 약121초 derived+SSH를 기다린 결과이므로 짧은21초 timeout이나 SDK7 성공의 higher-budget 효과/root cause로 설명하지 않습니다. 불필요한 extra index list를 생략하는 새 private normal terminal+idle close는 creation이 먼저 실패해 branch에 도달하지 못했고 live 검증·cure 증거가 아닙니다. 현재 아홉 소유 Broker 모두 독립 gone이며 resource9 실제 foreground143(2026-11-10 05:01:08.938–05:04:02.172 +09:00)입니다. 다섯 foreground timeout 미회수·모든 이전 unknown·세 cancel held·genuine SDK gate 미입증은 유지하고9 뒤 추가 resource는 없습니다.

과거46463e23 product snapshot은 Mac141/11skip/0fail, Windows150/2skip/0fail로 reader alias fix를 검증했습니다. owned sentinel junction 재현 후 exact canonical 검사/zero kernel reads/sentinel unchanged를 실제 확인했으며 real runtime/secrets는 사용하지 않았습니다. 더 최신인 이전 full7eddf80b와 그 이후 constructor delta는 아래 별도 범위입니다. 어느 과거 hash도 새 docs/constructor 전체를 덮지 않으며 G001은 active0/1입니다.

SDK 원 tuple close는 fresh list 없이 지원되지만 check/dispatch가 별도이므로 end-to-end atomicity는 미입증이며 endpoint_stale은 effect/signalling 후에도 가능합니다. opaque continuity·host autoexit/keepalive 필요·root cause/version parity는 미입증입니다. 새 managed-native factory source trace는 내부 capability를 통해 notifications BUS branch로 들어가므로 **managed SDK가 반드시 SDK-only answerAsk unavailable branch라는 주장은 틀립니다.** 실제 SDK-only placeholder의 unavailable은 유지하되 다른 branch입니다. durable gate 조건 !realUI&&!registrySource&&remoteEmitter의 supports는 항상 true이고 source listener 등록은 가능하지만, Windows7/9 binary parity/실제 initial UI/source binding·ordinary producer CAS/ack/한 번 소비는 미입증입니다. advanced gate disposition의 waiter.resolve 전 저장도 tool-consumed receipt가 아닙니다. 실험·새 public JSON selector·unknown retry 권한은 없습니다.

### 리뷰·보고서 작업 (work-unit, 기본 꺼짐)

`workunits enable --reason TEXT`(감사 기록)로 켜면 입력 `"workUnit": {"role": "review"|"report"}`를 받습니다. 프롬프트에는 `fleet-review/report.md`가 들어 있어야 합니다(`ROLE_PROMPT_INSTRUCTION`: 보고서를 UTF-8 Markdown으로 그 파일에만 쓰고 다른 파일·commit은 바꾸지 않음). base tree가 이미 `fleet-review/`를 추적하면 노드가 준비 전에 거절합니다(`unsafe_path`). `result TASK_ID`(ARGV 없음)로 회수하면 `fleet-review/report.md` 정규 파일 하나, 빈 patch, 유효 UTF-8, 보이는 글자 1개 이상(4 MiB 이하)일 때 `report_collected`, 아니면 `report_rejected`와 사유가 append-only 표 `task_deliverables`에 남습니다. 단 보고서가 4 MiB를 넘으면 노드가 회수 자체를 거절하므로(`unsafe_path`) 결과도 기록도 저장되지 않습니다(`report_rejected` 아님). **검증이 아닙니다.** phase는 `completed_unverified`, `verified=false` 그대로이며 대시보드는 `outcome.unverified`에서 빼 `reportsCollected`로 세고 "보고서 회수됨 · 검증 아님"(warn)으로 표시합니다. 취소·실패·보관·불명·미종료·미회수·영수증 없음(늦은 영수증 승인 포함)·테스트 claim/`TEST_UNKNOWN`이면 기록하지 않습니다. 역할 작업에는 ARGV 테스트와 Clawhip collect를 거절합니다(`ROLE_NO_TESTS`). 회수 직후 기록이 빠졌으면 `deliverable TASK_ID`(DB만, 노드 접촉 없음)로 한 번 기록합니다. 저장소·I/O 오류는 `unavailable`이고 거절이나 성공으로 보이지 않습니다.

리뷰는 `"workUnit": {"role": "review", "subject": {"taskId": "AUTHOR_TASK_ID", "branch": "BRANCH"}}`로만 제출합니다. `baseCommit`(리뷰 대상 head commit)은 같은 repoId의 역할 없는 Fleet 작업 `AUTHOR_TASK_ID`가 자기 Fleet 작업공간에서 만든 commit, 곧 그 작업의 저장된 결과 `outputHead`(그 작업의 baseCommit과 달라야 함)여야 하고, 그 작업의 노드가 결과 수집 때 그 commit이 작업공간에서 새로 만들어졌음을 증명했어야 하며(head가 baseCommit의 후손이고 baseCommit..head의 모든 commit이 어떤 ref(`refs/*`)·다른 worktree의 HEAD와 per-worktree ref(`refs/worktree/*`, `refs/bisect/*` 등)·저장소 ref와 주 worktree HEAD의 reflog에서도 닿지 않음; 노드의 저장소 루트가 주 worktree가 아니라 linked worktree이면 증명되지 않음; 그런 기록에 남은 기존 commit으로 HEAD를 옮기기만 한 결과, 그런 사람 commit 위에 만든 commit, 이 증명이 없는 이전 결과는 해당 없음). 이 증명은 result manifest에 넣지 않고 manifest·digest 밖의 별도 노드 질의(`provenance`)로 받아 자기 audit 행(`output_head_created`)에 남기므로, 6b95dde로 rollback해도 결과 검증 바이트는 같습니다. "새로 만들어졌음 증명"은 "이 저장소에 기록된 이력에서 닿지 않음"이라는 뜻이지 "Fleet가 작성함"이 아닙니다: 다른 linked worktree의 HEAD reflog에만 있는 사람 commit, ref 없이 들여온 객체(예: 에이전트가 `git fetch URL BRANCH` 뒤 FETCH_HEAD를 checkout한 commit), 만료된 reflog의 commit은 새로 만든 commit과 구별할 수 없어 증명됩니다(`workunits status`의 `reviewOrdering`에도 적혀 있음). 증명이 없으면 `NON_FLEET_COMMIT`으로 거절합니다(운영자 우회 없음). 노드는 준비 전에 `refs/heads/BRANCH`(대소문자까지 같은 정확한 ref 이름)가 정확히 `baseCommit`인지 확인하고 아니면 `identity_mismatch`로 거절합니다. 프롬프트에는 `VERDICT:`도 들어 있어야 하며(`REVIEW_PROMPT_INSTRUCTION`) 보고서 첫 줄(끝의 CR 하나 제외)이 정확히 `VERDICT: CLEAN` 또는 `VERDICT: NOT CLEAN`이거나 그 뒤에 공백과 `CLEAN`을 포함하지 않는 나머지가 오는 경우가 아니면(예: `VERDICT: CLEAN / NOT CLEAN`) `report_rejected: verdict_missing`입니다. 기록은 repoId, branch, head commit, 대상 작업, 증거 해시(`report_sha256`, `manifest_digest`), verdict에 묶입니다. 리뷰 session이 대상 작업의 session과 같으면 `report_rejected: reviewer_not_independent`이고, 대상 작업의 session을 알 수 없으면 기록하지 않습니다(`not_ready`). 역할 작업에 `inputPackage`는 받지 않습니다(`INVALID_INPUT`). verdict가 CLEAN이어도 검증이 아니며 phase는 그대로입니다.

커밋 생성 증명은 스위치가 켜져 있을 때 역할 없는 작업의 **첫** `fleet result`에서 한 번만 노드에 묻고(읽기 전용 `provenance` 요청 1회), 결과와 같은 트랜잭션에 `output_head_created` 또는 이유가 붙은 `output_head_unproven`(`not_created`: 노드가 새 commit이 아니라고 답함, `node_refused`: 노드가 효과 전에 거절함(예: `provenance`가 없는 이전 버전 노드), `node_failed`: 전송 실패·시간 초과 등(진단 포함), `reply_invalid`: 그 밖의 답) 감사 행으로 남깁니다. 다시 묻는 경로는 없습니다: 증명되지 않은 결과, 스위치가 꺼진 동안 또는 이전 Fleet 버전이 수집한 결과의 commit은 리뷰할 수 없고, 리뷰 제출은 `NON_FLEET_COMMIT`으로 거절되며 메시지에 기록된 이유(또는 증명을 묻지 않았음)가 나옵니다. **순서 계약**(`workunits status`의 `reviewOrdering`): 작성 작업의 에이전트는 분리된(detached) HEAD에서 commit하고(`git switch -c`/`checkout -b` 금지) 누구도 그 `fleet result` 전에 그 commit에 branch나 다른 ref를 만들지 않아야 합니다. 리뷰 branch는 그 뒤에 만듭니다. 그렇지 않으면 `not_created`입니다. 스위치가 꺼져 있으면 결과 수집은 work-unit이 없는 코드와 같습니다: `provenance` 요청도, 추가 감사 행도 없습니다. 다른 worktree의 HEAD는 공통 git 디렉터리의 `worktrees/` 항목 목록에서 읽어 git stdin으로 넘기므로 worktree 수가 명령줄 길이나 출력 상한에 걸리지 않습니다.

기존 역할 없는 작업은 `deliverable TASK_ID --legacy-report PATH --sha256 HEX --role review|report --actor NAME --reason TEXT`로 작업 하나씩 운영자 분류할 수 있습니다(PATH는 루트 `report-<uuid>.md` 또는 `fleet-review/report.md`이고 manifest의 유일한 항목, OS 사용자·호스트 기록, 별도 집계 `reportsClassified`, "운영자 분류 · 보고서 · 검증 아님"). sha 바인딩은 바이트 동일성만 증명하며 누가 보고서를 읽었다는 뜻이 아닙니다. `workunits disable --reason TEXT`는 아직 시작하지 않은 역할 작업이 있으면 거절합니다. rollback 전에도 같은 확인(그 작업 취소)이 필요합니다. 기록은 남고 꺼진 동안 화면에는 나오지 않습니다. 표만 있고 행이 없으면 inconsistent로 역할 제출과 기록을 거절하지만 조회는 됩니다.

### 결과 파일 내보내기 (`export`)

```sh
bun src/cli.ts --db .local/fleet.sqlite export TASK_ID /absolute/NEW_DIR [--include GLOB]... [--require GLOB]...
```

- 작업의 **하나뿐인 수집 결과**에서 파일을 꺼내 새 디렉터리 `NEW_DIR`에 쓰고 `fleet-export.json`(작업·attempt·노드·repoId·baseCommit·outputHead, `manifestDigest`, `manifestStatus`(수집된 manifest의 상태이며 이후의 작업 검증 상태가 아님), 파일별 경로·바이트 수·SHA-256)을 함께 남깁니다. `manifestDigest`는 `tasks`/`show`가 보여 주는 저장 결과 digest와 같습니다.
- 저장된 결과가 있으면 노드에 연결하지 않습니다(노드가 꺼져 있어도, 작업공간이 바뀌거나 사라져도 같은 바이트). 없으면 먼저 일반 `result TASK_ID` 수집을 한 번 수행하므로 그 거절(`RESULT_NOT_READY`: 권위 있는 실행 종료 전, `ARCHIVED_TASK` 등)을 그대로 따릅니다. 영수증 없는 원래 검증기의 `TEST_UNKNOWN`은 그 소유자가 아직 임대를 쥐고 있으면 code가 있는 stdout 거절이고, 소유자가 사라졌거나 임대가 없으면 `result`와 같이 code 없는 stderr JSON입니다. 노드 쪽 거절도 code 없는 stderr JSON입니다. 그래서 레인이 아직 쓰는 중인 사본은 내보낼 수 없고, 같은 작업의 모든 export는 같은 바이트입니다. 처분(`task dispose`)된 작업은 `result`와 같이 저장 결과가 있어도 `ARCHIVED_TASK`로 거절합니다.
- `--include`(없으면 모든 파일)와 `--require`는 수집 경로에 대한 Bun.Glob 패턴입니다(`*`는 `/`를 넘지 않음, `review/**`는 하위 전체). `!`로 시작하는 패턴(부정)은 `INVALID_INPUT`으로 거절합니다. `--require` 패턴마다 파일이 하나 이상 맞아야 하며 맞는 파일은 항상 내보냅니다. 삭제된 경로는 내보내지 않습니다.
- 거절은 stdout 한 줄 JSON `{ok:false, taskId, code, error}`와 종료 1입니다: `EXPORT_DEST_EXISTS`(대상이 이미 있음: 수집 전 확인, 그리고 내보내는 동안 같은 대상에 다른 export 등이 먼저 쓴 경우. 단 마지막 확인과 이름 변경 사이의 짧은 틈에 만들어진 것은 rename 규칙상 교체될 수 있습니다: POSIX에서는 **빈 디렉터리**, Windows에서는 **파일**. 그 밖의 경우는 거절입니다), `EXPORT_DEST_PARENT`, `TASK_NOT_FOUND`, `EXPORT_REQUIRED_MISSING`(맞지 않은 패턴 목록), `EXPORT_PATH_CONFLICT`(수집 파일이 `fleet-export.json` 경로를 씀), `EXPORT_WRITE_MISMATCH`, 그리고 code가 있는 수집 거절(`RESULT_NOT_READY`, `ARCHIVED_TASK` 등). 전송 실패 등 그 밖의 오류는 stderr JSON입니다. 어떤 실패에서도 `NEW_DIR`은 만들어지지 않습니다: 같은 부모 아래 비공개(0700/0600) 임시 디렉터리에 쓰고 다시 읽어 SHA-256을 확인한 뒤에만 이름을 바꿉니다.
- DB에는 수집이 필요할 때의 일반 결과 저장 외에 아무것도 쓰지 않습니다. `--read-only`에서는 거절됩니다. **검증도 성공도 아닙니다**: phase·verified는 그대로입니다. 바이트 검사로 작업을 닫으려면 `fleet-export.json`의 SHA-256으로 `result TASK_ID ARGV.json`을 실행합니다(저장된 수집 결과와 같은 바이트이므로 이른 사본 때문에 실패할 수 없습니다). 그렇지 않으면 `task dispose`로 기록합니다.

## 선택한 변경과 정확한 객체 전송

`input preview`는 명시한 파일만 현재 커밋과 비교해 생성·수정·삭제·실행 모드·바이너리 바이트를 묶습니다. `includeObjects:true`이면 정확한 커밋과 현재 tree/blob만 포함하고 부모 이력·다른 커밋·선택하지 않은 dirty 파일은 보내지 않습니다. 파일 1024개, 전송 및 실제 펼쳐지는 입력은 최대 16MiB로 제한하며, 경로 혼동·비밀 파일·symlink·gitlink·무결성 실패는 거절합니다.

요청 JSON은 `repo`, `repoId`, 실제 전체 `baseCommit`, 선택한 `paths` 배열, `includeObjects`를 명시합니다. 다음 명령은 아직 승인하지 않은 패키지를 0600 파일로 보관하고, 경로·동작·바이트 수·해시·총량을 출력합니다.

```sh
bun src/cli.ts input preview .local/input-request.json .local/input.pending.json
bun src/cli.ts input authorize .local/input.pending.json ACTUAL_DIGEST operator:approved .local/input.authorized.json
```

두 번째 명령의 digest는 실제 preview 출력과 같아야 합니다. 승인된 패키지 JSON 전체를 작업 JSON의 `inputPackage`에 넣으면 node helper가 저장소 ID·커밋·전체 작업 해시와 별도 패키지 해시를 확인한 뒤, 새 작업공간에만 적용합니다. 기존 dirty 파일은 건드리지 않습니다. 객체가 포함되면 노드의 작업 전용 `.inputs` 저장소로 가져오며, `.git/shallow`의 공식 Git 경계로 부모 이력 생략을 명시합니다. 이는 전체 clone이나 history 복사가 아닙니다.

독립적인 객체 준비는 `bun src/cli.ts input import .local/input.authorized.json /absolute/NEW-task-owned-repository`로 할 수 있습니다. 기존 대상은 절대 덮어쓰지 않습니다. 이 명령은 base 객체만 준비하며, 선택 변경은 identity가 결합된 Fleet 작업 준비에서 적용됩니다. 원본 저장소는 읽기만 합니다. 입력 승인·객체 이동은 의존성 설치나 실행 권한 확대가 아닙니다. private pending/authorized 파일에는 실제 소스가 있으므로 공개 배포하지 마세요.

입력 게시는 **새 작업 전용 공간을 단독 소유하고 아직 에이전트를 시작하지 않은 준비 단계**에만 사용합니다. 원래 바이트·파일 종류·링크 수를 확인하고 부모 핸들에 고정해 원자적으로 게시하지만, 악의적인 같은 OS 사용자 동시 작성자에 대한 inode 조건부 교체를 보장하지는 않습니다. Windows의 Git 실행 모드는 index에 보존하며 Unix 권한을 Windows ACL로 꾸며 대체하지 않습니다. 실제 Windows 준비·실행·결과 증거는 여전히 필수입니다.

## 질문

`poll`에서 받은 현재 workflow 질문의 `question_id`, `answer_binding`, `answer_schema`를 사용합니다. 응답 파일:

```json
{"questionId":"PUBLIC_QUESTION_ID","answerBinding":"PUBLIC_BINDING","answer":{"selected":["opt_0"]}}
```

```sh
bun src/cli.ts answer TASK_ID .local/answer.json
```

답변 직전에 같은 session/turn의 workflow 질문을 다시 조회합니다. 일반 ask의 ID나 화면의 tool-call ID를 추측해 대입하지 않습니다. accepted는 소비 완료나 실행 진행 증거가 아니며 `poll`로 별도 확인해야 합니다.

일반 ask는 `bun src/cli.ts ordinary TASK_ID`로 별도 `sdkTransport`의 공개 `tail --all-events --strict --attach-only`에서 발견한 후보만 보여 줍니다. **발견은 답변 권한이 아닙니다.** 조사한 CLI 계약에는 현재 질문→원 runtime turn 귀속과 조건부 답변 fence가 없어 답변은 명시적으로 차단합니다. `src/ordinary.ts`에 정확한 근거 파일·행과 필요한 공개 계약이 있으며, compatible SDK observer 같은 대안은 해당 버전/ABI와 동일 권한이 검증된 후에만 채택할 수 있습니다. 이 상태를 workflow 승인 성공으로 표시하지 않습니다.

## SSH 노드

`--agent-dir`는 공개 Coordinator와 SDK transport 둘 다에 호출별 `GJC_CODING_AGENT_DIR`로 전달합니다. 공유 설정은 바꾸지 않습니다. 프로필은 `--model-profile NAME`, 노드의 `modelProfiles`, 작업의 `required.modelProfile`로 선언하며 공개 생성의 `mpreset`에 전달합니다. `required.model`의 provider/model pin과 다른 값이고 서로 바꿔 해석하지 않습니다.

`transport`는 명시 설정된 command/args로 Coordinator stdio를 실행합니다. SSH는 인증 운송 수단일 뿐이며 PTY를 요구하지 않습니다. 선택 필드 `transport.timeoutMs`(정수 5000~600000 ms)는 이 transport의 호출 하나(initialize, tools/list, create·prompt·answer·close 등 효과가 있는 tool call)마다의 응답 제한입니다. 읽기 전용 관측 호출(read_turn·list_questions)의 제한은 max(이 값, OS 하한 POSIX 30000·win32 180000)입니다. 이는 바뀐 계약입니다: 이전에는 읽기도 이 값을 그대로 썼으므로, 예를 들어 POSIX 노드에 5000을 설정하면 읽기 제한은 5000에서 30000으로 올라가고 효과가 있는 호출은 계속 5000입니다. 없으면 OS 기본값을 씁니다: POSIX 노드 30000(기존 값, 측정 최대 6.3초), `os: "win32"` 노드 120000(측정 평균 17.7~20.1초·최대 29.5초이고 47회 중 6회가 실제로 전달된 채 30초에 시간 초과됨; 기존 제한과 최장 관측값의 4배이며 노드 helper의 기존 120초와 같음). 범위를 벗어나거나 정수가 아니면 `node add`가 `INVALID_INPUT`으로 거절합니다. 읽기 제한은 이 값보다 짧아지지 않습니다: 엄격한 inspect의 읽기 시간 초과도 `unknown`을 기록하므로 읽기를 짧게 하면 불명 상태가 늘 뿐입니다. 시간 초과 뒤 동작은 바뀌지 않습니다(여전히 `unknown`, 재전송 없음). `node list`는 각 노드의 `effectiveRpcTimeoutMs`를 함께 보여주고, 시간 초과 진단(`failureDiagnostic.timeoutMs`)에 실제 적용된 값이 남습니다. 온보딩 probe(5초)와 placement preflight(명시 `timeoutMs`, 기본 10초)는 자체 제한을 유지합니다. 작업은 예약 시점의 `nodeSnapshot`을 쓰므로 바꾼 값은 이후 예약된 작업부터 적용됩니다. 이 필드를 Fleet 노드 설정에 넣으면 원격 helper의 NODE_CONFIG에도 같은 값을 넣어야 합니다(노드 digest 비교), 원격 helper도 이 필드를 아는 버전이어야 합니다. 노드마다 고정된 별도 Coordinator namespace/state root, 좁은 허용 workspace root, `SESSION_COMMAND=gjc`, `REQUIRE_WORKTREE=false`, `--attach-only` 설정을 유지해야 합니다. 재시작 때 다른 namespace로 바꾸면 같은 실행 조회가 아닙니다.

원격 파일 작업은 별도 `workspaceTransport`로 `bun /installed/module/src/node.ts /local/nonsecret-node-config.json`를 실행하는 **단발성** 프로그램을 사용합니다. 이 command/args는 이미 신뢰된 SSH를 통해 전달하도록 운영자가 설정합니다. 예를 들어 SSH args에 host와 원격에서 이미 승인·설치된 프로그램 경로를 넣습니다. 이 모듈은 원격 설치/배포를 하지 않습니다. `src/node.ts`는 stdin의 한 JSON 요청을 처리하고 종료하며, 원격 config의 저장소/작업공간 허용목록을 재검사합니다. 허브가 임의 root를 요청해 허용목록을 넓힐 수 없습니다. 원격 준비/결과 실제 증거가 없는 노드는 운영 준비 완료로 표시하지 마세요.

## 복구와 안전 경계

신규 실행을 영구 차단하는 로컬 rollback은 `bun src/cli.ts --db EXISTING_DB --cap MATCHING_CAP rollback`입니다. API `FleetStore.enterRollback()/dispatchStatus()/assertDispatchEnabled()`는 기존 null-task audit `rollback_dispatch_disabled`를 IMMEDIATE transaction에서 한 번/idempotent로 저장합니다. 새 schema/epoch나 reenable/reset/release 경로는 없고 code/DB/patch를 되돌리지 않습니다. writable CLI는 Fleet/transport/input 전에 수행하며 --read-only는 store 전 거절합니다. submit/admission/reservation 및 prepare/create/prompt/answer/cancel-abort/close/result-test/stop의 **새 claim**을 이미 예약된 작업에도 DISPATCH_DISABLED로 막고 원 IDs/keys/held를 보존합니다. node drain/disable은 새 선택과 예약 후 새 작업 전송(prepare/create/approval-attach/prompt claim)을 막고, rollback은 예약 후 모든 새 claim을 막습니다. 이미 claim·전달됐을 수 있는 효과는 원 증거로 완료될 수 있어 remote atomic fence/old binary 배제/기존 실행 강제중단은 아닙니다. marker 없는 오래된 restore도 안전하다고 증명되지 않았으며 새 DB로 unknown을 우회하지 않습니다.

rollback 뒤에도 writable DB의 정확한 공개 read·local observation/audit/reconciliation·backup은 허용합니다. 물리적 --read-only는 snapshot view여서 poll bookkeeping을 저장할 수 없습니다. inspect 연결은 실제 gjc_coordinator_read_turn/list_questions만 요구하고 create/send는 요구하지 않습니다. 필수 read 부재/불완전 questions는 held, SID 부재는 unknown 그대로이며 synthetic settlement는 없습니다. 기존 cached receipt는 관측일 뿐 새 효과 권한이 아닙니다.

여기서 schema 불변은 table/column/schemaVersion/migration/epoch/format 변경 없음을 뜻합니다. 새 guard lookup용 `audit_global_kind` partial index(`audit(kind) WHERE task_id IS NULL`)만 기존 writable constructor transaction에 추가하며 readonly는 DDL 전에 반환합니다.10,000 audit 행의 실제 EXPLAIN은 SCAN→indexed SEARCH를 보였지만 latency/speedup benchmark나 remote authority가 아닙니다.118pass/19.34s와 bounded review23 CLEAR는 index 전 범위이며 post-index focused/full Mac·Windows는 parent가 docs freeze 뒤 검증합니다. G001/unknown 보존은 불변입니다.

새 typed telemetry는 기존 audit 경계에서만 실제 TransportError class의 before_send|unknown을 기록합니다. message/publicResponse/가짜 generic 속성으로 certainty를 추론하지 않고 실패 await 직전 known opID만 잡아 성공 직후 지웁니다. bounded type/code/source/actual certainty만 whitelist하고 legacy tool_refused suffix는 신뢰하지 않습니다. 정상 SDK invalid_public_sdk_response 상수는 유지하며 raw error/stack/response/prompt/answer/binding/path/argv·metric ID label·추가 diagnostic DB transaction은 없습니다. generic/역사/unsupported certainty는 unavailable, 원 transportFailure reply/held-key semantics는 불변입니다.

현재 joined rollback/operator/read-only/observability는118pass/0fail/1332assertions/19.34s입니다. 이전0809 full Mac191/11skip/0fail/2050·Windows200/2skip/0fail/2139(202tests/16files,45-file8fbecce…/bc3ee679…binding)는 새 rollback/typed delta 전 역사이며 최신 full Mac/Windows와 readonly architect review는 docs freeze 뒤 parent 소유입니다. controlled endpoint/SQLite test는 새 SDK/orphan 증거가 아닙니다. G0010/1·원 AC/R·모든 unknown/세 cancel held·nine cleanups!=settlement·다섯 foreground 미회수/no Resource10은 불변입니다.

`bun src/cli.ts --db EXISTING_DB --cap MATCHING_CAP observability` 또는 `--read-only ... observability`는 항상 readonly DB의 coherent deferred local SQLite snapshot을 조회합니다. API는 `FleetStore.observability()`입니다. reserved_slots/active_tasks/unknown_tasks/approval_tasks는 겹칠 수 있는 LOCAL snapshot gauges이지 원격 live 수가 아니며 collection label을 포함합니다. SQL counters는 null-task KEY_CONFLICT까지 모든 해당 recorded audit를 세고, 최신100 제한은 안전 투영 logs에만 적용합니다. versioned event-time IDs/digests/receipt refs와 atomic unknown→reconciled link는 새 audit에만 적용하며 old row를 보강하지 않습니다. 알려진 code whitelist만 내보내고 prompt/answer/binding/path/argv/raw response/error text와 metric ID labels는 내보내지 않습니다.

latency/reuse/suppressed counts는 bounded STORE_INSTANCE 메모리 한정, completed finite≥0 monotonic span만 표본이며 restart/no-op unknown origin은 no sample/unavailable이지 historical0이 아닙니다. remote live/question/epoch/codeRevision/transport coverage 부족은 명시하고 local stale/fence/warning을 remote fence/gap/external alert로 포장하지 않습니다. telemetry 실패는 primary error/held/replay를 바꾸지 않습니다. 이전 focused49(35readonly+11observability+3storage)는 역사이며 최신 storage는4개입니다. 이전7eddf80b full도 새 constructor를 덮지 않으며 전체 최신 검증은 pending입니다. P2:388/full G7/G001 완료 주장은 없습니다.

로컬 관측 전용 CLI는 `bun src/cli.ts --read-only --db EXISTING_DB --cap MATCHING_CAP tasks`이며 show/events/node list/observability/results status/results check/daemon status/inert help만 허용합니다. 다른 명령은 파일 입력·store·Fleet import·transport 전에 READ_ONLY입니다. 기존 privacy projection/identity/held/key를 유지하고 --db/--cap 누락·옵션값 혼동은 거절하되 ./--read-only 파일명은 유효합니다. API `new FleetStore(path, cap, {readOnly:true})`는 SQLite readonly/create:false/strict/query_only와 existing regular single-link ladder v1/v2/v3(아래 migration ladder)/GFLT/cap을 요구하며 mkdir/create/chmod/DDL/journal/audit를 바꾸지 않습니다. mutation/backup은 효과 전에 거절, writable 기본 동작 불변, 이전 binary retrofit 없음, live WAL SHM/read lock은 물리적 불변 보장이 아닙니다.

`unknown`/`blocked`/`stale_poll_failure`/`abandoned_poll`/`cancel_unknown`/`refused`/`result_validation_rejected`/`node_operation_failure`/`preparation_reevaluation`/`resource_return_unknown`/`resource_return_operator_override`/`resource_return_blocked_by_node`/`resource_return_refused` 감사 이벤트의 `data.failureDiagnostic`은 운영자 진단 전용이며 거부 기본(deny-by-default)입니다(`resource_return_blocked_by_node`의 기존 문자열 `data.diagnostic`과는 다른 필드이며, 저장된 노드 차단 레코드 자체는 바뀌지 않습니다). 던져진 값에서 읽는 것은 다음뿐입니다: 프로토타입 체인을 직접 따라가는 클래스 판정(`instanceof`와 같은 결과, Proxy는 trap을 부르지 않고 `unclassified`)과, Fleet 자체 클래스(FleetError/TransportError, NodeReplyError는 TransportError)에 한해 getter·toString·Proxy trap 없이 읽는 자체 데이터 속성 `code`, 그리고 `transport:transport_timeout`으로 분류된 TransportError에 한해 같은 방식으로 읽는 자체 데이터 속성 `timeoutMs`(1~600000 정수일 때만 저장). 메시지·이름·스택·cause·길이·해시 등 오류 텍스트에서 파생된 값은 어떤 필드에도 저장하지 않습니다. 저장되는 것은 (a) Fleet이 정의한 식별자 `source`·`phase`(precondition/claim/call/validate/record)와 해당 시 `operationKind`·Fleet가 발급한 UUID `operationId`, (b) 고정 목록의 `errorClass`(FleetError/TransportError/SyntaxError/TypeError/RangeError/Error/non_error/none/unclassified), (c) `[a-z0-9_:.-]` 72자 이하의 이름공간 코드 `code` — 소스가 정의한 FleetError 코드(`fleet:<소문자>`), TransportError 코드(`transport:<코드>`, `tool_refused:<원격 사유>`와 노드 응답 `node_refused:`/`node_failed:<오류:세부[:상관 ID]>`는 접두어만, 노드 helper 클라이언트 코드 `node_transport_failed`/`node_timeout`/`node_output_limit` 포함), 오류 없는 조건(`condition:`) — (d) `message`: 그 코드로 표에서 찾은 고정 문구, (e) `transport:transport_timeout`일 때만 `timeoutMs`: 만료된 호출별 제한(ms)뿐입니다. Fleet 자체 클래스가 아닌 오류(일반 Error, Node errno 오류 등)는 클래스와 위치만 남고 코드는 `unclassified`입니다. 표에 없는 코드도 모두 `unclassified`가 됩니다. 저장 전과 표시 전에 허용 필드만으로 다시 만들고 문구는 코드에서 다시 계산합니다. `events`는 이벤트 그대로, `show`는 현재 `reason`을 설정한 최신 `unknown`/`blocked`/`cancel_unknown` 이벤트의 진단을 `failureDiagnostic`(`event`·`sequence` 포함)으로 표시합니다. 상태 전이·사유 문자열·no-replay fence·정산·재분류·자원 반환 판단은 진단을 읽지 않으며 observability 투영에도 포함되지 않습니다. 진단은 증거가 아닙니다. 기존 이벤트 필드(예: `reason`의 `tool_refused:<사유>`, 운영자 해제 목록의 `error`)는 변경하지 않았습니다. 스키마 변경은 없습니다. 별도 clawhip 제어 DB의 `commands` 행은 진단 열이 없으므로 고정 문구만 저장합니다(그 뒤의 Fleet 실패는 Fleet DB 이벤트에 진단을 남깁니다). 상태를 저장할 수 있는 모듈의 모든 catch와 unknown/blocked를 기록하는 조기 반환은 `test/catch-site-audit.test.ts`의 표에 분류되어 있어야 합니다.

readonly35 focused 결과는 위 current49 union에 포함됩니다. pre-observability compatible-reader 실제 G7 rehearsal Mac659d/Windows516ed는 fresh copies의6 application-table 사실/main bytes/mode/no-new-sidecars와 원 Windows unknown/verified Mac identity를 보존하고 runnable reservation/drain/restore 뒤 read-only start를 승격·새 intent 전에 거절했습니다. 이는 이전 binary 호환·remote epoch fence/live dispatcher/alerts/현재 원격 수/full G7/G001 인수가 아닙니다. 새 source 전체 Mac/Windows 검증은 parent가 docs freeze 뒤 수행합니다.

운영 DB snapshot은 기존 source DB와 **아직 존재하지 않는** 목적지를 명시합니다. `--cap`은 원 DB의 값과 같아야 합니다. 목적지 부모는 운영자가 소유·통제하는 기존 로컬 디렉터리여야 하며, source와 목적지 경로를 다른 프로세스가 교체하거나 목적지 SQLite companion을 만들지 않도록 하세요.

기존 helper FULL13 masking fix와 별도로 constructor autoabort에서도 native CHECK275가 unconditional ROLLBACK의 ERROR1에 가려짐을 실제 isolated child로 확인했습니다(FULL/I/O 증거 아님). 최신 store constructor catch는 best-effort try의 inTransaction guard 뒤 **같은 primary error**를 재던지며 outer close/schema/다른 경로는 불변입니다. 새 네 번째 실제 storage case는 child-only native INSERT OR ROLLBACK fault로 error identity/CHECK275/inTransactionfalse, prototype 복원·connection close·integrityok/partial tables 없음·version/appId0과 같은 DB 정상 재초기화를 확인했습니다. 이전 constructor max_page_count wrapper 시도는 inconclusive입니다. 현재 storage4pass/0fail/73assertions/10.15s만 새 delta 증거이며 full 최신 Mac/Windows와 architect 재검토는 pending입니다. BUSY만 기존15초/10초 상수, 새 child4초 failsafe/default5초이며 모델 replay·power-loss·constructor FULL을 주장하지 않습니다. 이전 BUSY live-reference fixture 실패/교정은 보존합니다.

```sh
bun src/cli.ts --db .local/fleet.sqlite --cap 2 backup .local/fleet-backup-001.sqlite
```

`FleetStore.backup(destination)`과 위 명령은 SQLite `VACUUM INTO`로 하나의 committed read snapshot을 목적지 옆의 새 private staging 디렉터리(0700, 파일 0600)에 page 단위로 써서 **committed WAL을 포함한 일관된 DB snapshot**을 만듭니다. main DB 파일을 그대로 복사하거나 source WAL을 checkpoint하지 않습니다. task/attempt/session/turn, node snapshot, manifest, held 슬롯, unknown 사유, pending operation ID/key/payload와 audit를 그대로 보존하며 원격 dispatch/replay·슬롯 해제·자동 startup을 하지 않습니다. DB 전체를 메모리에 올리지 않으므로 크기 제한이 없고(이전의 `backup_size_limit_256_mib`는 없어졌습니다; 300 MiB+ DB 테스트), free page는 복사하지 않으므로 `migrate results --apply` 뒤 VACUUM 전의 큰 DB도 바로 백업되며 백업은 live page 크기만큼입니다. 실행 중 staging 파일만큼의 디스크 공간이 목적지 디렉터리에 필요합니다. root runtime dependency는 추가하지 않습니다.

staging 복사본만 SQLite read-write로 열어 `PRAGMA journal_mode=DELETE`를 적용하고 반환 mode, `quick_check`, application_id와 `fleet_meta`/`user_version` 일치를 검사한 뒤 닫습니다. 참조 blob을 복사·검증하고 staging 파일을 fsync·해시한 뒤에야 exclusive hard link로 목적지 이름에 게시하므로 목적지 이름은 미완성 백업을 가리키지 않습니다. 수동 header 수정이나 source mode 변경은 없습니다. 최종 main bytes의 SHA/크기를 반환하며 그 main만 새 파일명으로 정확히 복원해 companion 없이 읽는 증거가 있습니다. 단 normalizer 직후 readonly open 전에도32KiB SHM이 남는 실제 측정이 있어 self-contained main 증거를 SHM cleanup 보장으로 확대하지 않습니다. 정상 writable `FleetStore` open은 복구본을 WAL로 전환하지만 명시적 read-only open은 그렇지 않습니다.

성공 JSON의 `path`는 절대경로, `sha256`은 실제 snapshot 바이트의 SHA-256, `bytes`는 바이트 수입니다. 목적지는 exclusive link로만 생기고(mode 0600) 게시 전에 `fsync`됩니다. 부모 디렉터리도 flush하고(POSIX `fsync`, Windows kernel32 `FlushFileBuffers` on a `FILE_FLAG_BACKUP_SEMANTICS` 디렉터리 핸들) `directorySynced`를 반환합니다. 디렉터리 fsync를 지원하지 않는 POSIX filesystem에서만 이 값이 false이며, filesystem/hardware의 전원 장애 내구성이나 Windows ACL의 0600 동등성을 보장하지 않습니다. 목적지 또는 `-wal`/`-shm`/`-journal`이 이미 있으면 거절하고 기존 바이트를 건드리지 않습니다. 실패는 bounded 오류(`backup_failed`, `backup_destination_exists`)로 보고하며, 실패하면 이 호출이 새로 만든 staging 디렉터리·DB·`.results` 디렉터리를 제거합니다(`.results`에 이 호출이 쓰지 않은 항목이 있으면 그 디렉터리와 staging은 남기고 다음 재시도가 `BACKUP_LEFTOVER`로 알립니다. 제거 자체가 실패할 수 있으므로 오류 뒤 남은 파일은 복구본으로 사용하지 말고 새 목적지를 사용하세요). 프로세스가 강제 종료되어 정리하지 못한 경우, 같은 목적지로 다시 `backup`하면 이 도구가 만들었다고 증명할 수 있는 잔여물만 지웁니다: 이름의 고유 token과 목적지·host·pid를 기록한 `owner.json`이 있고 그 pid가 이미 끝났으며 backup이 쓰는 파일만 담은 `DEST.backup-<token>` staging 디렉터리, 그리고 그 기록에 identity(dev:ino:birthtime)가 남은 채 DEST가 게시되지 않은 `DEST.results`(이 도구가 쓰는 `<sha256>/data` blob(바이트가 이름의 SHA-256과 일치)과 `<sha256>.tmp-*` 임시 디렉터리만 담고 있을 때만, 재귀 삭제 없이 파일 하나·디렉터리 하나씩 지웁니다). 그 밖에 잔여물일 수 있는 것(기록이 없거나 깨진 staging, 살아 있을 수 있는 프로세스의 staging, 만든 뒤 identity를 기록하기 전에 종료된 `DEST.results`, 그 밖의 항목(다른 이름의 파일·디렉터리, symlink, 바이트가 다른 blob)을 담은 `DEST.results`, 게시(link) 직전 이후에 종료되어 DEST만 다른 곳으로 옮겨진 `DEST.results` — 이 경우 메시지가 옮긴 DB와 함께 두라고(지우지 말고 옮기라고) 알립니다)은 건드리지 않고 `BACKUP_LEFTOVER`(`backup_leftover: … remove exactly [경로…]`)로 정확히 지울 경로를 알려 주며 거절합니다. 이미 게시된 DEST는 절대 덮어쓰지 않습니다(`backup_destination_exists`). 백업에는 prompt·답변·파일 내용 등 source의 민감 데이터가 포함되므로 보호된 로컬 저장소와 접근 권한을 유지하세요. 백업은 모든 table(task/operation/audit/node, resource-return lease·node block, result switch·fence)을 담은 DB 파일과, snapshot에 externalised result가 있을 때만 만들어지는 같은 이름의 `DESTINATION.results` 디렉터리(아래 result store)로 구성되며(externalised result가 없으면 `results.path:null`이고 디렉터리를 만들지 않습니다) 원격 workspace, Git object, runtime/provider 상태를 별도로 백업한 것으로 간주하지 않습니다.

**복사 성공은 restore 검증 성공이 아닙니다.** 복구 연습은 원본과 별개의 새 복사본 경로를 같은 cap으로 정상 `FleetStore`에서 열고 `tasks()`/`task(id)`/`getOperation(id, kind)`/`events(id)`를 비교하는 것입니다. CLI의 로컬 조회는 `bun src/cli.ts --db .local/fleet-backup-001.sqlite --cap 2 tasks`와 `bun src/cli.ts --db .local/fleet-backup-001.sqlite --cap 2 show ORIGINAL_TASK_ID`입니다. 원 task/attempt/session/turn/manifest와 unknown/held, operation ID/key/digest가 같고 pending operation이 재호출되지 않았는지 확인하세요. 정상 open은 복사본의 schema/cap을 검사하고 SQLite sidecar를 만들 수 있지만 원본을 수정하거나 작업을 시작하지 않습니다. 기존 DB에 덮어쓰기/merge/자동 restore는 제공하지 않으며, 원본과 복사본을 동시에 dispatch하는 두 허브로 운영하지 마세요. 같은 지원 Bun/SQLite 환경에서 검사하며 OS 간 운반, 원격 상태의 연속성, 전체 운영 복구 인수는 별도 검증 대상입니다.

**Result store (`DB.results`)는 기본적으로 꺼져 있습니다.** 이 build를 배포·실행하고 result를 수집해도 DB는 production ladder v2 그대로이며 result는 지금과 정확히 같게(`canonicalJson(task)`, `resultManifest` inline) row에 저장되므로 코드 롤백(0289d27, 52374c9)이 언제나 가능합니다. 운영자가 `results enable --confirm-one-way --reason TEXT`(API `enableResultStore({actor, reason})`)를 실행해야만 켜집니다. 켜는 것 자체는 ladder를 움직이지 않으며(v2 code가 무시하는 `result_externalisation` switch table 한 행과 audit) `results disable --reason TEXT`(API `disableResultStore`)로 끌 수 있습니다. 유일한 one-way 단계(v2→v3, 아래 ladder)는 켜진 뒤 처음으로 externalised row를 commit하는 transaction 안에서만 실행됩니다. 켜진 뒤에는 새로 저장되는 result manifest에서 schema가 고정한 네 필드(`patch`, `files[i].contentBase64`, `tests[i].stdout`, `tests[i].stderr`)만, 정상 UTF-8이고 1024 bytes 이상일 때 task row 밖 `DB.results/<sha256>/data` 불변 blob으로 저장합니다. 이미 있는 inline row는 그대로이며 `migrate results --apply`(켜진 뒤에만 허용, 꺼져 있으면 `RESULT_STORE_OFF`)가 그것을 줄이는 명시적 방법입니다. test argv·cwd·receipt·digest·알 수 없는 필드와 task의 `result`(receipt-less settlement `settlement`, `lateReceipt`와 그 `acceptance` 포함)는 항상 row 안에 남습니다. row는 `resultExternal: {version:1, digest, skeleton, blobs:[{path,sha256,bytes}]}`를 저장하고 blob 참조는 별도 `blobs` 목록에만 있으므로 manifest 데이터가 참조로 해석되지 않습니다. 저장 전에 전체 rehydrate 결과가 원본 canonical JSON과 같음을 증명하고, result를 읽는 모든 read(`task()`/`tasks()`/`show`/`result`/검증/backup)는 blob 크기·SHA-256과 manifest 전체 digest를 검증합니다. blob이 없거나 손상되면 그 read는(read-only 포함) `RESULT_INTEGRITY`로 실패하며 저장된 status/digest를 검증 없이 보고하지 않습니다. blob 읽기는 DB 파일과 같은 정책을 씁니다: `DB.results`, `<sha256>` 디렉터리와 `data`의 각 구성요소를 `lstat`으로 확인해 symlink(Windows junction 포함)·FIFO·장치·디렉터리를 거절하고, `O_NOFOLLOW|O_NONBLOCK`(POSIX)으로 연 descriptor를 `fstat`해 정규·단일 link·참조 크기 파일만 읽습니다. 그래서 FIFO가 reader를 멈추게 할 수 없고, symlink된 `.results`를 통해 gc가 다른 곳을 지울 수 없습니다. blob은 private 임시 디렉터리에서 쓰고 fsync한 뒤 디렉터리 rename으로 게시하며 기존 blob을 덮어쓰지 않고, 디렉터리 항목은 row commit 전에 flush합니다(위와 같은 POSIX/Windows 방식). 프로세스 kill 내구성은 테스트했지만 전원 장애·디스크 캐시 동작은 OS/하드웨어 보장에 의존합니다.

**복원은 두 경로를 함께 옮깁니다.** `backup.sqlite`를 `fleet.sqlite`로 복원하면 `backup.sqlite.results`도 `fleet.sqlite.results`로 옮겨야 하며, 없으면 externalised task를 읽을 때 `RESULT_INTEGRITY`가 납니다. 백업은 snapshot이 참조하는 blob만 바이트 그대로 복사·검증하고 대상이 rehydrate됨을 확인한 뒤 DB 파일을 만들며, 이미 있는 `DESTINATION.results`는 merge하지 않고 `backup_destination_exists`로 거절합니다. 결과 JSON의 `results`는 `{path, blobs, bytes, inventorySha256}`이고 `inventorySha256`은 sha256 순으로 정렬한 `<sha256> <bytes>` 줄(각 줄 LF 종료)의 SHA-256입니다. DB를 옮기거나 이름을 바꿀 때도 `DB.results`를 함께 옮기세요.

```sh
bun src/cli.ts --read-only --db .local/fleet.sqlite --cap 2 results status # off/on, ladder, inline/external 수
bun src/cli.ts --db .local/fleet.sqlite --cap 2 backup .local/fleet-pre-v3.sqlite   # 첫 externalised row 전 v2 백업(롤백 경로)
bun src/cli.ts --db .local/fleet.sqlite --cap 2 results enable --confirm-one-way --reason "CHG-123"  # switch ON(audit); ONE-WAY 단계는 첫 externalised row에서
bun src/cli.ts --db .local/fleet.sqlite --cap 2 results disable --reason "CHG-124"  # switch OFF(audit): 새 result는 다시 inline
bun src/cli.ts --db .local/fleet.sqlite --cap 2 migrate results            # dry-run: inline manifest row 수/bytes
bun src/cli.ts --db .local/fleet.sqlite --cap 2 migrate results --apply    # (enable 뒤에만) row마다 전체 round trip 검증 후 축소
bun src/cli.ts --read-only --db .local/fleet.sqlite --cap 2 results check  # 참조 blob 전부 검증
bun src/cli.ts --db .local/fleet.sqlite --cap 2 results gc                 # dry-run: 제거 후보
bun src/cli.ts --db .local/fleet.sqlite --cap 2 results gc --apply         # write lock 안에서 미참조 blob·중단 임시 디렉터리 제거
```

`results check`는 missing/corrupt(참조 task id 포함)/rows/unreferenced/temporary/unknown 항목을 보고하고 missing·corrupt·rows가 있으면 exit 1입니다. `migrate results --apply`는 row마다 별도 write transaction에서 새 encoding이 원래 row 전체와 canonical하게 같게 decode됨을 확인한 뒤에만 row를 줄입니다. 실패한 row는 바이트 그대로 남고 `failed[{taskId,code,message}]`로 보고되며(`message`는 code에 따라 정해진 고정 문구이고 오류 원문은 출력하지 않습니다. Fleet 오류는 그 code(`RESULT_INTEGRITY`, `RESULT_STORE_OFF`, `MIGRATION_NOT_APPLIED` 등), SQLite 오류는 `DB_BUSY`(다른 연결이 write lock을 잡고 있음: 그 writer가 끝난 뒤 다시 실행)·`DB_FULL`·`DB_CONSTRAINT`·`DB_ERROR`, result 디렉터리 OS 오류는 `RESULT_DIR_DENIED`·`RESULT_DIR_FULL`·`RESULT_DIR_ERROR`, 그 밖의 값은 `STORE_ERROR`로 보고됩니다) 나머지 row는 계속 진행합니다(실패가 있으면 exit 1). row update가 적용되지 않으면 `MIGRATION_NOT_APPLIED`로 실패 처리하며 migrated로 세지 않습니다. 참조된 blob이 손상된 경우 같은 내용으로 다시 써도 덮어쓰지 않으므로 `results check`로 task를 확인한 뒤 백업에서 복원해야 합니다. 검토용 이전 후보(task 9c3c2e7c)의 `$resultManifest` row 형식은 지원하지 않으므로 그 후보로 migrate한 DB는 사용하지 마세요.

**Migration ladder와 format fence (`PRAGMA user_version`, `fleet_meta`, `fleet_features`).** `user_version`은 migration ladder 번호만 뜻하고 `fleet_meta.schema_version`은 항상 같은 값입니다. 이 build는 정확히 1(legacy, writable open이 2로 올림), 2(archived phase fence, production 52374c9/0289d27), 3(`fleet_features`)만 열고 그 밖의 값은 `--read-only`를 포함해 어떤 파일도 바꾸기 전에 `SCHEMA_VERSION`으로 거절합니다. v2→v3 단계는 open·`results enable`·dry-run이 아니라, switch가 켜진 상태에서 처음으로 externalised row를 commit하는 write transaction(그 result 저장 또는 `migrate results --apply`의 첫 row) 안에서만 실행됩니다. switch가 꺼져 있으면 어떤 경로도 이 단계를 실행하지 않습니다: `fleet_meta`를 `CHECK(schema_version=3)`로 다시 만들고, `fleet_features`를 만들어 `result-store-v1`을 기록하고, row-form trigger 두 개(`result_form_fence_insert`/`_update`: 한 row가 `resultManifest`와 `resultExternal`을 함께 가지면 어떤 connection의 쓰기든 `Result stored both inline and externalised`로 거절)를 만들고, `user_version=3`으로 바꾸고, `result_store_format_step` audit(fromVersion, toVersion, feature, firstTaskId, by `save`|`migrate`, switch를 켠 actor·reason)를 남깁니다. 이것과 첫 externalised row는 함께 commit되거나 함께 rollback됩니다(enable/save/migrate 모든 단계 kill 테스트). `results enable`은 switch 행과 `result_store_enabled` audit(actor, reason, inline/external 수, `oneWayStepTaken`)만 쓰고, 두 번째 호출은 아무것도 바꾸지 않습니다(`changed:false`). `results status`(read-only 허용)는 on/off(switch), `oneWayStepTaken`, ladder, feature, inline/external 수와 켠 시각·actor·reason을 보고합니다. 이후의 format 기능은 `fleet_features`의 행으로만 추가되며 `user_version`을 다시 움직이지 않습니다. v3를 아는 코드는 모르는 feature 이름이 하나라도 있거나 `result-store-v1`의 trigger가 없으면 `SCHEMA_VERSION`으로 거절합니다(must-understand). open 검증은 하나의 read transaction 스냅샷에서 하고 그 뒤에야 chmod·WAL 전환을 하므로, 거절된 open은 DELETE-mode 백업도 WAL로 바꾸지 않습니다. 켜진 뒤에도 이미 inline으로 저장된 result는 상태 저장 때 inline으로 남고 `migrate results --apply`로만 옮겨지며, archived task의 inline result는 migration을 포함해 어떤 경로로도 externalise하지 않습니다(`migrate results`는 `archived`로 셉니다). 이미 externalised된 task를 archive하면 row는 externalised로 남고 archived phase trigger는 v3에서도 그대로 동작합니다. fence 없는 DB(v2)의 externalised row는 "결과 없음"이 아니라 `RESULT_INTEGRITY`입니다.

**운영자 결과: 코드 배포와 `results enable`은 되돌릴 수 있고, 첫 externalised row만 되돌릴 수 없습니다.** switch가 꺼져 있는 동안, 그리고 켠 뒤 첫 externalised row 전까지(v2) DB는 production 코드(0289d27, 52374c9, 34d0622)가 그대로 열고 쓰며 이 build가 저장한 inline result도 같은 바이트로 읽습니다(실제 이전 tree로 테스트; CLI `tasks` 출력도 바이트 단위로 같음). 그 사이 `results disable`은 switch 흔적을 audit만 남기고 모두 지웁니다. 첫 externalised row 이후에 `results disable`을 하면 새 result는 다시 inline으로 저장되고 이미 externalised된 row는 그대로 읽히며(ladder는 v3에 남음) `migrate results --apply`는 다시 켤 때까지 `RESULT_STORE_OFF`로 거절됩니다. 첫 externalised row 이후 v2 코드는 DB를 `--read-only`를 포함해 open 단계에서 `SCHEMA_VERSION` (`Unsupported database schemaVersion`)으로 거절하고 수정하지 않으며, v2 code로 되돌리려면 첫 externalised row 전에 만든 백업을 복원해야 합니다(그 이후의 result와 상태 변경은 그 백업에 없습니다). inline 재구체화(downgrade) 명령은 없습니다. 순서: (1) 모든 이전 binary 프로세스(hub, dashboard, clawhip loop, cron CLI)를 멈추고, (2) `backup`으로 v2 백업을 만들고, (3) `results enable --confirm-one-way --reason TEXT`, (4) 필요하면 `migrate results --apply` 뒤 `VACUUM`(migration은 page를 비우기만 하므로 파일 크기는 VACUUM 전까지 줄지 않습니다; 보고서의 `freeBytes`가 회수 가능한 크기입니다. `backup`은 free page를 복사하지 않으므로 VACUUM 전에도 동작합니다). 이미 열려 있던 이전 binary 프로세스는 open 때만 버전을 검사하므로 one-way 단계 뒤에도 쓸 수 있지만, externalised row에 inline result를 덧쓰는 쓰기는 row-form trigger가 거절합니다(실제 0289d27/52374c9 프로세스로 테스트). 그래도 enable 전에 모두 멈추세요. 버전과 feature 행을 모두 지워 v2로 위조한 DB는 v2로 열리지만 그 안의 externalised row는 `RESULT_INTEGRITY`입니다(DB 쓰기 권한이 필요한 위조). `onboarding.ts preview/enroll`은 원래부터 버전을 검사하지 않고 `nodes`/`onboarding_hosts`/`audit`만 다루며 result row를 읽거나 쓰지 않습니다.

**result를 읽지 않는 소비자와 손상된 result의 영향 범위.** 예약·배치·`queue reconsider`·held charge·node 제거·대시보드(`/api/state`)·CLI `tasks` 목록·`watch`(TASK_ID, `--all-active`, `run --wait`)·audit attribution은 `taskStates()`/`taskState(id)`/`taskListing()`을 씁니다. 이들은 SQLite `json_remove(data,'$.resultManifest','$.resultExternal')`로 두 result 형식을 뺀 row만 JavaScript로 받으므로 blob을 열지 않고 inline result를 JS 문자열로 복사하거나 파싱하지 않습니다(gauge 수는 원래부터 SQL `json_extract`). 다만 SQLite가 같은 프로세스 안에서 각 row 전체를 한 번에 한 row씩 읽고 JSON으로 파싱하므로 최대 메모리는 전체 result 크기가 아니라 가장 큰 row 하나를 따르며, 고정된 메모리 수치는 보장하지 않습니다. CLI `tasks`는 base와 같은 `resultManifest: {digest, status, files, tests}`(files/tests는 개수)를 보이며, 이 값은 SQL에서 계산합니다: status·개수는 row(inline은 manifest, externalised는 row 안 skeleton)에서, digest는 externalised row의 저장 digest, 없으면 그 result의 `result_saved` audit digest, 둘 다 없으면 row 하나씩 inline manifest를 해시합니다(이 마지막 경우만 한 번에 한 result를 JavaScript에 올립니다). 이 listing은 blob을 열지 않으므로 표시된 digest는 검증된 값이 아니며, 검증은 `show TASK_ID`/`result`가 합니다. 따라서 blob이 없거나 손상되어도, 또는 row 하나가 두 형식을 함께 가져도 그 result를 소비하는 `task(id)`/`tasks()`/`show`/`result`/검증/backup만 `RESULT_INTEGRITY`로 실패하고 다른 task의 admission·목록·대시보드·`watch`는 계속됩니다. 실패-폐쇄의 비용: 손상된 blob이 하나라도 있으면 지원되는 `backup` 전체와 그 task의 상태 쓰기(cancel/archive/recordTurn처럼 `requireTask`를 지나는 경로)는 거절되므로 그때의 재해 복구는 서비스를 멈춘 뒤의 파일 복사와 백업 복원입니다. `results check`는 blob(missing/corrupt, task id 포함) 외에 row 수준 문제(`rows[{taskId, problem}]`: 두 형식 동시 존재, fence 없는 externalised row, 읽을 수 없는 참조, skeleton/digest가 맞지 않는 row)를 보고하며(`problem`은 고정 문구이고 오류 원문은 출력하지 않습니다) 하나라도 있으면 exit 1입니다. 참조를 읽을 수 없는 row가 있으면 `results gc`는 참조 집합이 불완전하므로 거절합니다. `results check`와 `results gc`(dry-run)은 writable store에서 참조 목록과 디렉터리 목록을 write lock 안에서 짧게 만들고(blob 검증은 lock 밖) `exact: true`를 보고합니다. `--read-only`에서는 lock을 잡을 수 없어 `exact: false`이며, 그때의 unreferenced/removable 목록에는 진행 중인 writer가 막 게시한 blob이 들어 있을 수 있습니다. 어떤 목록을 보고도 손으로 지우지 말고 `results gc --apply`(lock 안에서 다시 계산)만 사용하세요. digest는 무결성 검사이지 인증이 아닙니다: row를 고칠 수 있는 writer는 다른 task의 `resultExternal` 전체를 복사하거나 다른 blob을 가리키고 digest를 다시 계산할 수 있으며 이는 inline row와 같은 신뢰 수준입니다(소비 시 `Fleet.validateResult`가 manifest identity를 task에 묶습니다). externalisation은 row/DB 크기를 줄이지만 `task()`/`tasks()`는 여전히 result의 모든 바이트를 읽고 SHA-256을 계산합니다.

- caller/key와 입력 digest가 같으면 동일 task/attempt입니다. 다른 내용으로 같은 키를 쓰면 충돌입니다.
- 필수조건을 먼저 검사하고, 선호 노드→부하→고정 ID 순으로 배정합니다. 전체/노드 예약은 같은 SQLite transaction에서 결정합니다.
- create 전에 입력·intent를 저장하고, 응답을 받은 session ID를 저장한 뒤에만 prompt를 한 번 전달합니다.
- 응답 유실은 실패나 미전달로 추측하지 않습니다. `blocked_unknown`과 예약을 유지하고 새 노드/키로 재실행하지 않습니다. 재시작은 원래 ID 관측만 합니다.
- 읽기 실패만으로 생긴 불확실성은 동일 session/turn의 새 공개 관측으로 회복할 수 있습니다. 답변·prompt 등 효과의 불명 상태를 읽기 성공만으로 해제하지 않습니다. 허브의 영속 poll 순번은 뒤늦게 도착한 이전 조회·오류가 최신 상태를 덮지 못하게 할 뿐, 원격 실행 소유권이나 final-dispatch fence를 대신하지 않습니다.
- Coordinator의 동일 키·같은 인자 재호출은 지원되지만 이 adapter는 불명 효과를 자동 재호출하지 않습니다. 별도 읽기 전용 키 조회가 없으면 그 한계를 보존합니다. SDK `session.lookup`은 생성 전용이며 다른 actor의 Coordinator 요청 조회가 아닙니다.
- metadata terminal만으로 슬롯을 해제하지 않습니다. 원 runtime의 `agent_end` 출처, 정확한 session/turn, acknowledged·nonqueued runtime ID, live SDK idle, terminal session state를 함께 요구합니다. `report_status`로 작성한 종료는 거절합니다. 이 보수적 판정도 실제 설치 조합의 검증 전에는 분산 exactly-once 보장이 아닙니다.
- workflow 질문 조회가 불완전하면 종료를 판정하지 않으며, 질문이 남아 있으면 provisional 완료보다 승인을 우선합니다. 승인 대기→실행 관측은 같은 attempt에서 왕복할 수 있고 예약은 유지됩니다. accepted 답변만으로 소비 완료를 표시하지 않습니다.
- 새 커밋/branch가 없는 기존 허용 저장소의 detached worktree를 사용합니다. 사용자 dirty 파일을 reset/stash/삭제하지 않습니다. hooks, checkout filters, submodules, symlink 입력, 민감 파일과 경로 혼동은 거절합니다.
- 결과 파일은 `openat`으로 디렉터리 핸들에 고정해 열고 symlink/hardlink/경로 탈출/크기 초과를 거절합니다. digest는 무결성·귀속 증거이지 악의적 노드의 정직성 증명이 아닙니다.
- DB와 로컬 증거에는 prompt/질문/답변/파일 내용이 있을 수 있습니다. `.local`과 `.gjc`는 배포하지 않으며 파일 권한을 제한합니다. CLI/JSON 결과는 신뢰되지 않은 텍스트로 취급하세요.
- `tasks`/`show`의 관측·검증 증거와 결과 바이트는 digest/개수로 요약하고 `poll`도 원 prompt를 복제하지 않습니다. 파일·테스트 출력 전체는 명시적 `result` 회수에서 반환합니다. 검증 테스트 실패와 불명·거절된 작업은 해당 명령의 nonzero 종료 코드로 유지합니다.
- 입력 패키지는 예약 전에 전체 검증하며, 노드 helper는 선언된 OS/아키텍처와 실제 프로세스가 다르면 작업을 거절합니다. 새 POSIX 작업 디렉터리는 checkout 전에 0700으로 생성합니다. Windows ACL이 Unix mode와 동등하다고 추론하지 않습니다.
- `verify`와 `scripts/live-check.ts`는 매번 별도 UUID 증거 디렉터리를 만들고 실제 경로를 출력합니다. 앞선 snapshot의 manifest/stdout/stderr를 덮어쓰지 않습니다.
- 단일 허브만 지원합니다. 자동 lease 만료·소유권 이동·상태 삭제·추측 retry·merge/push/deploy는 없습니다.
- Bun의 `bun:ffi`는 공식 문서상 experimental입니다. Windows x64/Bun 1.4.0에서 실제 kernel32/ntdll 생성·교체·삭제·읽기, hardlink/junction 거절과 전체 작업 ID의 Git 준비를 검증했습니다. `FLEET_NATIVE_TEST_ROOT`에 별도로 승인된 기존 배타적 디렉터리를 명시하고 `bun test test/windows-native.test.ts`로 실행합니다. Windows가 아니거나 root가 없으면 이 검증은 skip이며 성공 증거가 아닙니다. writer의 디렉터리 핸들은 rename 대상 열기를 위해 READ|WRITE 공유만 허용하고 DELETE 공유는 계속 거절합니다. leaf/temp와 reader의 공유 제한은 유지합니다. Windows arm64·적대적 동시 쓰기·ACL 동등성·전체 운영 인수는 별도 경계입니다.
- Git 명령은 사용자·시스템 Git 설정과 상속된 `GIT_*` 주입을 호출별로 격리합니다. 저장소 자체의 checkout filter는 계속 거절합니다. Git 프로그램은 Git 호출마다 PATH의 절대 경로 항목(Windows는 `C:\…` 같은 드라이브 문자 항목만이며 UNC `\\server\share\…`와 `\\?\…` 항목은 찾지 않습니다)에서만 찾은, 이 사용자가 실행할 수 있는 첫 `git`(Windows는 `git.exe`만)으로 정하고 그 PATH 경로 이름 그대로 실행합니다(이름으로 분기하는 symlink launcher도 `git`으로 실행됨). 위치 판정은 그 프로그램의 최종 경로로 합니다. 캐시하지 않으므로 Git 업그레이드로 이전 경로가 사라져도 다음 호출은 새 경로를 씁니다. 시작 디렉터리, 빈·상대 PATH 항목, PATHEXT, `.cmd`/`.bat`은 쓰지 않으며, 그 최종 경로가 대상 저장소·task workspace·workspace root 안에 있으면 실행하지 않고 거절합니다. authorized source objects가 있는 prepare/preflight도 효과 전에 workspace root를 확인합니다. 이 거절(내부 코드 `git_untrusted_location`, 찾지 못하면 `git_unavailable`)에는 typed 범주가 없고 경로도 노출하지 않습니다: node 응답은 효과 전이면 `node_refused:internal:exception:<correlationId>`, 시작 뒤(예: collect)이면 `node_failed:internal:exception:<correlationId>`(certainty unknown)이며, `src/.node-errors.log`에는 그 correlation id와 `internal`만 남고, placement source probe는 `repo_or_base_unavailable`로 보고합니다. 따라서 운영자는 이 거절을 다른 내부 예외나 저장소 부재와 구분할 수 없습니다. Windows에서는 명령별 `core.longpaths=true`와 새 배타적 짧은 준비 경로→Git worktree move를 사용하며, 최종 task/attempt 경로는 바꾸지 않습니다. 시스템·사용자 Git 설정을 수정하지 않습니다. 원 runtime 결과 조회의 JSON은 공개 `--json-input-stdin`으로 전달해 SSH/Windows shell의 인용 변환을 피합니다.

최신 **이전 full freeze**7eddf80b는 Mac190pass/11skip/0fail/2040assertions(201tests/16files/39.76s), Windows199pass/2skip/0fail/2129assertions(147.14s/11native)입니다.45-file source40f112092880e232ad7dab23746a9ff4afa3df77c6738d880cb47276b36aaed8 binding은 ACCEPTANCE.md에 있으며 양 OS 실제 readonly observability도 historical main-only backup bytes/held1/unknown1를 보존했습니다. **그 이후 constructor repair/이 문서는 덮지 않습니다.** full 최신 검증은 parent가 freeze 뒤 수행하고 G0010/1·모든 unknown·다섯 foreground 미회수·no Resource10은 불변입니다.

## API

sidecar의 종료 turn ID가 비어 있는 설치 조합에서는 명시된 SDK transport의 `turn.result`로 원 runtime command/turn의 durable terminal receipt를 조회합니다. 다른 ID, unknown 또는 불완전한 receipt는 종료 증거가 아닙니다. 기존 `agent_end`, live idle SDK와 완전한 질문 조회 조건은 유지합니다. 결과 수집은 runtime 소유의 untracked `.gjc/`를 조회·반출하지 않으며, 다른 민감 파일과 tracked runtime 경로의 거절은 유지합니다.

```ts
import { FleetStore, Fleet } from './src/index';
const store = new FleetStore('.local/fleet.sqlite', 2);
try {
  const fleet = new Fleet(store, { localNodeId: 'local' });
  // store.putNode(explicitConfig); fleet.submit(input); await fleet.start(taskId);
  // await fleet.inspect(taskId); await fleet.answer(taskId, boundAnswer);
  // await fleet.result(taskId, explicitlyApprovedArgv); await fleet.stop(taskId);
} finally { store.close(); }
```

`src/contracts.ts`는 schema v1 공개 입력·상태 타입입니다. 저수준 `FleetStore.observe`와 `verifyResult`는 신뢰된 adapter 작성자용이며 원격 사용자가 임의의 종료 증거를 주입하는 HTTP endpoint가 아닙니다.

공개 루트는 `SdkUiApprovalBackend`와 `SdkUiAttachment`, `SdkUiDispatchContext`, `SdkUiRouter`, `SdkUiRouterOptions`, `SdkUiApprovalOptions` 타입을 내보냅니다. 애플리케이션이 기존 SDK의 Router factory를 명시적으로 공급하고 `new Fleet(store, { localNodeId: 'local', approvalBackends: [backend] })`로 등록합니다. 작업 입력의 `approvalContract: 'sdk-ui-waiter-v1'` 선택은 digest에 포함되며, 다른 계약과 알 수 없는 필드는 거절합니다. 이는 자동 승인이나 새 SDK 설치 경로가 아닙니다.

`FleetStore.recordOperationReceipt(taskId, kind, operationId, receipt)`는 원래 task/attempt/claim에 귀속된 영속 증거만 보존합니다. 동일 receipt의 재기록만 허용하고 다른 값의 덮어쓰기는 거절합니다. rollback 후 이미 claim한 효과의 늦은 receipt는 보존할 수 있지만 새 효과 실행·슬롯 해제·원격 종료를 승인하지 않습니다. 읽기 전용 Store는 동일 receipt의 재기록도 거절합니다.

### Node health: stability history and placement gate

`NodeHealthHistory` (`src/node-health.ts`) is a durable history of real node probes, kept in the
fleet DB itself. Its tables are all `node_health_*` and are created with
`CREATE TABLE IF NOT EXISTS`; `user_version`, `application_id` and `fleet_meta` are never
touched, so a fleet build without node health still opens, writes and backs up the same DB
(rollback needs no migration; the extra tables are simply ignored).

**The switch.** Node health takes part in scheduling only while the operator switch stored in
the DB (`node_health_gating`, latest row) is on. It is off by default (no row), it is changed
only by the audited `node-health gating on|off APPROVAL.json` command, and no environment
variable, CLI flag default or config value turns it on. Every decision reads it once, first
(`FleetStore.nodeHealthGating()`, a plain read; a missing table or row is off).

```sh
bun src/cli.ts node-health show [NODE_ID]                      # read-only; allowed with --read-only
bun src/cli.ts node-health gating on APPROVAL.json             # {"operator":"…","reason":"…"}; audited
bun src/cli.ts node-health gating on --force APPROVAL.json     # override the stability guard; audited like on, prints forced: true
bun src/cli.ts node-health gating off APPROVAL.json            # already off: prints unchanged: true, writes nothing (no table, migration or row)
bun src/cli.ts node-health bootstrap NODE_ID --reason TEXT     # switch off: refused (exit 1, node_health_gating_off), opens and writes nothing
```

**Switch off (default): scheduling is exactly main.** `submitPlacement`, `reservePlacement`,
`reconsiderQueue`, pinned dispatch and operator `run` execute their unchanged pre-feature
bodies: no history is opened, nothing is probed or recorded, no lock is taken, and the
decisions, exclusions and audit events are identical to main for any node history. This is
proven by `test/node-health-differential.test.ts` (randomized seeded workloads over seven
nodes, replayed with no history and with empty, stable, mixed, recovering, random, corrupt,
toggled histories and a concurrent producer, and against a pristine main tree via
`FLEET_BASE_ROOT`; a negative control shows the harness detects the gate when it is on).
History is produced only by the `ui` hub producer (not `--read-only`, not `--no-probe`, and only
while the switch is on; one history, every enabled node every 20 s, stream samples stamped on
receipt as evidence) and by an explicit `node-health bootstrap` (switch on only; while off it is
refused with `node_health_gating_off` before the history is opened). A `ui` started with the switch
off opens the history read-only: it creates no table, writes no row, probes nothing and schedules
no producer. A running producer re-reads the switch every tick and stops for good once it reads
off (or cannot read it); after `gating on`, (re)start `ui`. `ui --read-only` and `node-health show` open the history
read-only (`query_only`); on a DB without the tables they show empty history and create
nothing. While off, the dashboard (page, `/api/state`, websocket state) shows no node health at
all: no `nodeHealth`, no `nodes[].health`, identical to the dashboard without node health;
`node-health show` still reports the stored history and the switch.

**Switch on.** Each decision (submit, reserve, each queue reconsider candidate, pinned
dispatch, `run`) first probes every hard-eligible node (Coordinator tools/list, then the
guarded Broker `sdk session list --attach-only`; nodes in parallel, each probe bounded by the
preflight timeout, default 10 s), THEN takes fresh resource samples, records one observation per
probed node, runs the unchanged preflight on the fresh samples, and excludes automatic
candidates that are not stable (`node_unstable` plus the cause in the durable selection audit).
The probes therefore add up to two timeouts of latency per decision, but they never age the
samples admission judges. A pinned dispatch onto a ready but unstable node is reserved with a
`node_health_warning` event in the same transaction. Results carry `health` (`mode: "enforce"`
and the per-node decisions; the CLI shows it as `placement.nodeHealth`). A health error (a
corrupt state row, `SQLITE_BUSY`, an unopenable history) never aborts the decision: it fails
closed with `node_health_unavailable` (automatic candidates excluded, the task stays queued;
a pinned ready node is still reserved with a warning). The result reports it as
`nodeHealth.error` = `{code, stage, errorClass}` (fixed code, Fleet-defined stage, error class;
never the error text, never stored); a failed sidecar copy of a pinned warning is reported the
same way as `healthWarningMirrorError` (`node_health_mirror_failed`, stage `mirror`). Samples from `--resources` files are
admission input only and never health success evidence. A resource-return node block
(`return-unblock`) is a separate concept: it never marks a node unstable, and node health never
blocks returns. Archived tasks keep their events and exclusions.

**Switching on with little history: exactly what happens.**
1. A node with no history is `no_history` and is not eligible for automatic selection. A node
   with some history needs `consecutive` (3) counted probes, or `recoveryConsecutive` (5) after
   any failure, before it is stable.
2. If no enabled node is stable, every automatic decision excludes every node at once: the task
   is queued (not failed) with each node's cause in its selection audit, and `queue reconsider`
   admits it once a node becomes stable.
3. Pinned dispatch (`required.nodeId`) onto a ready node still works, with a
   `node_health_warning`.
4. A node without a guarded `sdkTransport` (no `sdkTransport`, or an ssh one whose remote
   command cannot be guarded) can never observe the Broker list dimension, so it can **never**
   become stable (`unobserved:brokerSessionListOk`) and stays excluded from automatic selection
   for as long as the switch is on, although main schedules it. `show`, the gating preview and
   the dashboard mark it (`neverObservable`, "… 관측 불가 · 적용 시 자동 배정 영구 제외").
5. Guard: `gating on` without `--force` is refused (exit 1, `node_health_not_stable`) while any
   enabled, non-draining node is not stable, and prints the preview (per node `stable`,
   `wouldBeExcluded`, `failingDimensions`, `consecutiveGood/required`, `neverObservable`, plus
   `allExcluded`). With `--force` the switch is set anyway and the preview is printed with it.
6. Getting to stable: nothing is recorded while the switch is off (`bootstrap` is refused and
   `ui` does not produce), so a DB without earlier history needs `gating on --force`, then one
   `node-health bootstrap NODE_ID` per node (4 probes / up to 130 s fresh, 6 / 210 s recovering);
   automatic selection excludes the nodes that are not yet stable meanwhile. With the switch on, a `ui` started after `gating on` needs about 80 s (fresh) or 160 s
   (after a failure) of producer probes. With the switch on, each CLI
   decision also probes and records, but as a one-shot process it only counts under the
   restart bound below (129 distinct processes for a fresh node), so do not rely on it.
7. `gating off` restores main's decisions from the next decision on.

**Rule.** A probe with any dimension `false` (Coordinator reachable, Broker session list, hub
resource sample) resets the node: `count = 0`, and from then on `recoveryConsecutive` counted
probes are needed. A good probe counts when it is the first after a reset, when its writer (one
`NodeHealthHistory` instance) proves with its own monotonic clock that it is at least
`spacingMs` (default 30 s) after one of its own probes since the last counted one, or when good
probes from `restartFallbackWriters` (default 64) distinct writers were recorded since the last
counted one. Every dimension must also have been observed `true` since the reset. Automatic
admission additionally needs the decision's own probe (`decision_probe_required` otherwise).
No cross-process elapsed time is ever used; time only grants credit, and a failure always
resets. Wall time is display only.

**Resource evidence reads no wall clock.** A hub sample is success evidence only when the
receiving process stamped it with the history's own monotonic clock on receipt, and only while
its monotonic age is within the admission policy's `maxSampleAgeMs`. The dashboard stamps each
stream sample on receipt; the CLI stamps each fresh sample on receipt through the
`sampleResourcesOnce` per-sample callback (never `--resources` files); bootstrap stamps its
`sampleResources` result. A wall-stamped sample can only report a failure (`ok: false`). The
unchanged base resource admission (`src/admission.ts`) still judges sample age with the wall
clock; that check is admission input, not health evidence.

**Bounds** (default policy). One long-lived writer at cadence `c` is stable after
`1 + (need - 1) * ceil(30 s / c)` probes (60 s fresh, 120 s after a failure at `c` = 30 s; 80 s
and 160 s at the `ui` cadence of 20 s), plus one cadence per count when other writers
interleave. Under any restart pattern without a failure, a node is stable once good probes from
`1 + (need - 1) * 64` distinct process lifetimes were recorded (129 fresh, 257 recovering;
21.5 / 42.8 min at a 10 s crash loop). The single trust assumption is that a process's
monotonic clock never runs faster than real time. A slow, frozen or backward clock, a restart
or a copied database can only delay stability. Without a producer, an outage that falls
between decisions is never observed: run `ui` as the producer before relying on the switch.

**Operations.** While the switch is on, the `ui` producer sends two remote calls per enabled
node every 20 s (a Coordinator tools/list and a Broker `sdk session list --scope all`), whether
or not anyone is viewing, including Windows nodes; this load on real hosts is not measured. Both wait in the
`ui`'s per-destination SSH queue, so they never overlap another login of this process to the
same host (the Coordinator session holds the queue for its whole tools/list). A refused
`gating on` is decided on the read-only history view and creates no table. The switch state
lives in the DB: run `node-health gating off` before rolling back to a build without node
health, otherwise the switch silently comes back on when this code is deployed again.

Not exercised: real `performance.now()` behaviour across a host suspend or VM pause, real
cross-host SQLite sharing, and the producer's probes against real hosts.
