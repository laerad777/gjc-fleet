# FIX — 작업 시작 전에 실패한 옛 장부 기록이 세션 닫기를 막는 문제 (GJC 수정)

## 결론

**고쳤습니다. 로컬 커밋 2개를 만들었고, push·PR·배포는 하지 않았습니다.**

- **주원인 수정:** 장부(lifecycle ledger)에 "작업을 시작하기도 전에 실패했다"는 것이 기록 자체로 증명되는 옛 기록이 있으면, 이제 broker가 그 기록 때문에 다른 세션의 close / retire / delete / resume을 거부하지 않습니다. 실제 사고 노드(mini)의 3줄을 그대로 옮겨 재현해 보면, 수정 전에는 close가 막히고(`true`) 수정 후에는 통과합니다(`false`).
- **진단 보존:** coordinator `stop_session`이 이제 `close_failed` / `detail: "unavailable"` 대신 `detail: "legacy_lifecycle_ambiguous"`를 돌려줍니다. 운영자가 "broker 장애"와 "장부 fence(장부 기록 때문에 요청을 막는 안전장치)"를 구분할 수 있습니다.
- **CLI:** 소스 변경은 필요 없었습니다. 현재 upstream `dev`의 CLI는 이미 `diagnostics: [{code: "lifecycle_legacy_history_ambiguous"}]`를 JSON과 텍스트 출력 모두에 넣습니다. `sdk session close`(`--if-idle` 포함·미포함) 경로에서 이 진단이 실제로 나오는지 확인하는 회귀 테스트를 추가했습니다.
- **coordinator 접속이 세션의 자동 종료를 막는 문제:** 고치지 않았습니다. 작고 안전한 수정이 없습니다. 이유는 5절에 있습니다.

| 항목 | 값 |
|---|---|
| 체크아웃 | `/Users/jerome/Workspace/dev/gajae-code` (origin = `https://github.com/Yeachan-Heo/gajae-code.git`) |
| 새 worktree | `/Users/jerome/Workspace/dev/gajae-code/.worktrees/lifecycle-legacy-preeffect-fence` |
| 브랜치 | `fix/lifecycle-legacy-preeffect-fence` (upstream 추적 없음) |
| 시작점 | `git fetch origin dev` 직후의 `origin/dev` = `273ead6cad` |
| 커밋 1 | `28f4cbb4a936104b28d7bba75ceb035548f7c5e8` fix(sdk): stop pre-effect legacy create failures from fencing every session |
| 커밋 2 | `38681c41b8d6d0e9c2658130aca7fd6955df26e2` fix(coordinator): report the broker legacy-history fence instead of unavailable |
| 패치 | `patches/0001-fix-sdk-stop-pre-effect-legacy-create-failures-from-.patch`, `patches/0002-fix-coordinator-report-the-broker-legacy-history-fen.patch` (`git format-patch origin/dev..HEAD`) |

기존 브랜치와 worktree, 설치된 gjc, `~/.gjc`, 장부 파일, 실행 중인 broker와 세션은 건드리지 않았습니다. 조사 보고서가 보던 체크아웃(`~/.worktrees/gajae-code/windows-exact-remove-delete-share`)도 같은 저장소(`/Users/jerome/Workspace/dev/gajae-code/.git`)의 worktree입니다. 그 체크아웃에서는 읽기만 했습니다.

---

## 1. 무엇을 바꿨나

### 1.1 broker 장부 검사 (`packages/coding-agent/src/sdk/broker/lifecycle-ledger.ts`)

`hasLegacyIdentity` 안의 `unrelatedTerminal` 판정에 한 가지 경우를 추가했습니다. 새 비공개 메서드 `#isPreEffectFailure(entry)`가 참이면, 그 기록은 대상 세션과 무관하다고 봅니다. 참이 되려면 아래 조건을 **모두** 만족해야 합니다.

- 상태가 `terminal_error`
- `effectMarker` 없음
- 세션 ID 없음 (`intendedSessionId`, `resultSessionId` 둘 다)
- `effectIntent`, `durableEffects`, `startupFailure` 없음
- `unresolvedCleanupResponse`, `uncertainCleanupSessionId(s)` 없음
- 응답(`response.error.cleanup`)에 정리(cleanup) 데이터 없음. canonical 여부와 관계없이 하나라도 있으면 해당하지 않습니다.
- 메모리에 남은 그 identity의 이력에 `effect_started`나 `awaiting_ready` 줄이 없음

이 예외는 다음 조건에서만 적용됩니다. 특정 세션을 대상으로 하는 요청(`sessionTarget`이 있는 close/resume/delete/reconcile_uncertain)이어야 하고, 그 기록이 호출자 키를 다른 대상에 다시 쓴 것(`keyReuseIdentities`)이 아니어야 합니다. 정확히 같은 옛 identity를 찾아 옮기거나 재생하는 단계(broker.ts의 `legacyIdentity`/`legacyTargetIdentity` 처리)는 이 검사보다 먼저 일어나며 바뀌지 않았습니다.

**왜 이 조건이면 안전한가 (근거):**
- 현재 코드에서 `effect_started`로 넘어가는 경로는 `lifecycle.ts` 전체를 뒤져서 모두 확인했습니다. 모든 경로가 effect marker, 세션 ID, effect intent, durable effects 중 하나를 기록합니다. 예외는 `cleanup_pending` 응답 경로인데, 여기서는 `transition()`이 정리 대상 세션 ID를 `intendedSessionId`에 강제로 넣습니다(`Cleanup response lacks a canonical session fence`로 검사).
- `transition()`은 이전 줄의 필드를 그대로 이어받습니다(`{...previous, ...fields}`). 그래서 한 번 기록된 marker나 세션 ID는 terminal 줄에도 남습니다. 압축(compaction)으로 중간 줄이 사라져도 마지막 줄에는 남아 있습니다.
- 압축되지 않은 이력이 남아 있으면 이력도 따로 확인합니다. 그래서 `effect_started`까지 갔던 기록은 terminal 줄에서 증거를 잃었더라도 통과하지 못합니다.
- 사고 노드의 3줄(`/tmp/rc/fence3.txt`)에는 `version, identity, requestHash, state, ts, response, responseDigest` 필드만 있고, 이력은 `accepted → terminal_error`입니다. 위 조건을 정확히 만족합니다.

### 1.2 coordinator (`packages/coding-agent/src/coordinator-mcp/server.ts`)

- `PUBLIC_ERROR_MESSAGES`에 `legacy_lifecycle_ambiguous`를 추가했습니다. 이 표에 없는 코드는 `publicErrorCode()`가 전부 `unavailable`로 바꿨는데, 이 코드는 이제 그대로 나갑니다. `stop_session`의 `detail`, 도구 응답의 `error.code`, 멱등성 재생 응답(`boundedPublicValue`)에 모두 적용됩니다.
- 숨은 동작 변화를 막았습니다. 지금까지 이 거부는 `unavailable`로 보였습니다. 그래서 delegate 도구(`isTransientDelegateAuthorityFailure`)와 coordinator retirement(`isRetirementRetryable`)에서는 "재시도 가능"으로 처리됐고, 멱등성 키(같은 요청이 두 번 실행되지 않도록 붙이는 키)가 봉인되지 않았습니다. 코드가 보존되면 이 판단이 "재시도 불가 → 키 봉인"으로 바뀔 수 있었습니다. 그래서 두 판정 함수에 `legacy_lifecycle_ambiguous`를 명시적으로 넣어 이전과 똑같이 재시도할 수 있게 했습니다. 이 거부는 broker가 요청을 받아들이기 **전에** 일어나므로 실제 효과가 없습니다.
- `close_refused`는 바꾸지 않았습니다. 요청 범위 밖이고, 다른 재시도 판정에 영향을 줄 수 있어서입니다.

### 1.3 문서와 changelog

- `docs/sdk-session-cli.md`의 "Legacy lifecycle admission fence" 절에 이번 예외(작업 시작 전 실패가 증명된 `terminal_error`)를 추가했습니다.
- 저장소 규칙에 따라 `CHANGELOG.md`는 직접 고치지 않고 조각 파일 두 개를 추가했습니다. `packages/coding-agent/changelog.d/legacy-preeffect-lifecycle-fence.md`와 `packages/coding-agent/changelog.d/coordinator-legacy-fence-detail.md`입니다.
- 커밋 메시지는 저장소의 lore 형식을 따랐습니다(Constraint/Rejected/Tested/Not-tested 등).

---

## 2. 추가하거나 바꾼 테스트

`packages/coding-agent/test/sdk-broker.test.ts`에 새 묶음 `legacy session.create rows that failed before any effect`를 추가했습니다. 사고 때의 기록 모양을 그대로 만들어 씁니다(`model_profile_registry_error`, marker 없음, 세션 없음).

| 테스트 | 기대 |
|---|---|
| admits close of an unrelated live session | 가짜 WebSocket 호스트를 둔 **live** 세션을 broker index에 등록합니다. close가 fence를 통과해 호스트까지 전달됩니다(호스트의 typed `flush_failed` 응답으로 확인). 키가 붙은 close 기록이 장부에 남고, 옛 기록은 바뀌지 않습니다. `ifIdle: true` close도 통과합니다. **수정 전에는 실패**했습니다(`legacy_lifecycle_ambiguous`). |
| admits close, resume, delete, and reconcile_uncertain for any other target | 네 작업 모두 fence를 통과합니다. **수정 전에는 실패**했습니다. |
| admits a reused key whose only legacy row failed before any effect | 의도한 변화입니다(4절). |
| keeps a terminal_error row with an effect marker fenced | 계속 거부 |
| keeps a terminal_error row whose retained history reached effect_started fenced | 계속 거부 |
| keeps a terminal_error row with effect or cleanup evidence fenced | effectIntent, durableEffects, cleanup 응답 각각에서 계속 거부 |
| keeps a terminal_error row recording the requested session fenced | `intendedSessionId`나 `resultSessionId`가 대상과 같으면 계속 거부 |
| keeps unsettled legacy rows without a session or marker fenced | `accepted`, `effect_started`, `awaiting_ready`, `terminal_uncertain` 모두 계속 거부 |

기존 테스트 2개도 조정했습니다. 둘 다 바로 이번 사고 모양을 "거부되어야 한다"고 고정하고 있었습니다.
- `sdk-broker.test.ts` "keeps terminal target-inclusive legacy delete keys fenced across target reuse": `terminal_error` 경우에 `effectMarker`를 넣었습니다. 키 재사용 fence를 검사한다는 원래 의도는 그대로 유지됩니다(`terminal_ok` 경우는 변경 없음).
- `sdk-legacy-admission-diagnostic.test.ts` "final legacy rows with matching or missing target evidence remain fenced": 경우를 세 가지로 나눴습니다. 대상 세션이 일치하는 경우, 세션이 없는 `terminal_ok`, 세션이 없고 marker가 있는 `terminal_error`이며, 셋 다 계속 거부됩니다. 새 테스트 "a legacy terminal_error row with no session or effect evidence does not fence an actual delete"는 실제 관리 세션 삭제가 성공하는지 확인합니다.

CLI: `sdk-legacy-admission-diagnostic.test.ts` "sdk session close failures name the legacy fence in JSON and text output"를 추가했습니다. `runSdkSessionCli({action:"close", ifIdle: true|false, …})` → `PublicCommandFailure`가 나오고, JSON에는 `diagnostics[0].code = lifecycle_legacy_history_ambiguous`, 텍스트 stderr에는 `"code":"lifecycle_legacy_history_ambiguous"`가 들어 있는지 봅니다.

coordinator: `test/coordinator-mcp/stop-session.test.ts` "reports a broker legacy-history fence as its own close_failed detail and stays retryable"를 추가했습니다. broker가 fence를 반환하면 `{ok:false, reason:"close_failed", detail:"legacy_lifecycle_ambiguous", closed:false}`가 나오고 세션 기록은 그대로 남습니다. fence가 풀리면 같은 stop이 `closed:true`로 끝납니다. **수정 전에는 실패**했습니다(`detail: "unavailable"`).

---

## 3. 실행한 명령과 결과

worktree: `/Users/jerome/Workspace/dev/gajae-code/.worktrees/lifecycle-legacy-preeffect-fence`. 테스트는 `packages/coding-agent`에서 실행했습니다.

| 명령 | 결과 |
|---|---|
| `git fetch origin dev` → `git worktree add -b fix/lifecycle-legacy-preeffect-fence .worktrees/lifecycle-legacy-preeffect-fence origin/dev --no-track` | 성공, HEAD `273ead6cad` |
| `bun run setup:worktree` (AGENTS.md가 정한 worktree 전용 설치) | exit 0. 첫 시도는 백그라운드로 돌렸다가 `bun install`이 Killed:9로 끝나서, 포그라운드로 다시 실행했습니다. 빌드가 `packages/natives/native/index.d.ts`에 빈 줄 하나를 추가했는데, 커밋 전에 되돌렸습니다. |
| (수정 되돌린 상태) `bun test test/sdk-broker.test.ts -t "failed before any effect"` | 5 pass / **2 fail**: live close, other-target 두 테스트. 회귀 테스트가 결함을 재현함 |
| (수정 적용) 같은 명령 | 7 pass / 0 fail |
| (수정 되돌린 상태) `bun test test/coordinator-mcp/stop-session.test.ts -t "legacy-history fence"` | **1 fail** (`detail: "unavailable"`) |
| `bunx biome format --write` (수정한 5개 파일) | exit 0 |
| `bun --cwd=. run check` (packages/coding-agent: markit-vendor 검사 + `biome check .` + `tsc --noEmit`) | **exit 0**. 경고 3개는 손대지 않은 파일(`src/sdk/host/query/handlers.ts`, `src/session/agent-session.ts`, `test/managed-lock-reclaim-churn.test.ts`)에서 원래부터 나던 것 |
| `bun run check:doc-source-paths` (루트) | exit 0 |
| `bun run check:public-sync` (루트) | exit 0 |
| `bun test test/sdk-broker.test.ts test/sdk-legacy-admission-diagnostic.test.ts test/sdk-lifecycle-idempotency-restart.test.ts test/sdk-lifecycle-ledger-retention.test.ts test/sdk-spawn-authority.test.ts test/sdk-spawn-anchor-attestation-cli.test.ts test/coordinator-mcp/stop-session.test.ts test/coordinator-mcp/session-reaper.test.ts` (포맷 후) | **exit 0**, 348 pass / 0 fail |
| `bun test test/coordinator-mcp/ test/coordinator-mcp-server.test.ts` (포맷 후) | **exit 0**, 454 pass / 2 skip / 0 fail |
| 사고 기록 재생: `bun /tmp/lpf-incident-replay.ts`. `/tmp/rc/fence3.txt`의 6줄을 임시 agentDir에 쓰고 `LifecycleLedger.hasLegacyIdentity`를 호출함 | 수정 전 코드(`origin/dev` 파일을 임시 복사해 실행): `fences close: true`. 수정 후: `fences close: false`. 3개 identity 모두 `terminal_error`로 경고 없이 읽힘. 임시 파일은 삭제했고 worktree는 깨끗함 |

실행하지 않은 것: 루트 전체 `bun run check`(Rust 포함)와 `bun run test`(전체 TS+Rust)는 느려서 돌리지 않았습니다. 실제 노드의 장부, broker, 세션에 대한 검증도 금지 사항이라 하지 않았습니다.

---

## 4. 위험 분석

**새로 통과되는 경우는 정확히 하나입니다:** 세션을 대상으로 하는 요청이 오고, 그 요청을 막던 유일한 옛 기록들이 "작업 시작 전 실패 증명" 조건(1.1)을 만족하는 경우.

- **같은 효과가 두 번 날 위험:** 없습니다. 작업이 시작되지 않은 요청은 바꾼 것이 없으므로, 새 요청을 받아도 같은 효과가 겹치지 않습니다. 정확한 옛 identity를 재생하는 처리는 이 검사보다 먼저 일어나며 바뀌지 않았습니다.
- **키 재사용 (의도한 동작 변화):** 호출자가 예전에 쓴 키를 다른 대상에 다시 쓰는 경우입니다. 그 키의 예전 옛 기록이 작업 시작 전 실패였다면, 이제는 거부하지 않습니다. 이런 기록은 세션 ID가 없어서, 어떤 키와 대상에서 나온 기록인지 계산할 수 없습니다. 그래서 사고 때 같은 기록과 구별할 방법이 없습니다. 예전에 이 경우가 거부된 것도 "키 재사용을 탐지해서"가 아니라 "세션 ID가 없어서"였습니다. 효과가 없었으므로 겹칠 효과도 없습니다. 남는 영향은 하나입니다. 같은 키로 원래 요청을 나중에 다시 보내면, 예전 실패를 재생하는 대신 `idempotency_conflict`를 받을 수 있습니다. 둘 다 실패이고 효과는 없습니다. 이 변화는 테스트와 문서(`docs/sdk-session-cli.md`), 커밋 Directive에 명시했습니다.
- **오래된 릴리스가 남긴 기록:** 2026-07-31(`b1876e593d`) 이전 코드에서는 `cleanup_pending`으로 `effect_started`에 간 줄이 세션 ID를 강제로 받지 않았습니다. 이런 기록이 `terminal_error`로 끝나고, 응답에서 cleanup 데이터를 잃고, 압축으로 이력까지 사라졌다면 이론상 예외 조건을 통과할 수 있습니다. 하지만 현재 `transition()`은 이런 경우 이전 cleanup 응답을 `unresolvedCleanupResponse`로 옮겨 두며, 그것도 조건에서 확인합니다. 그래서 위험은 아주 좁습니다. 해당 시기에 기록된 줄로 직접 검증하지는 못했습니다(Not-tested로 기록).
- **coordinator:** 코드 하나를 공개하고 재시도 판정 두 곳에 같은 코드를 추가한 것뿐입니다. coordinator의 다른 판정(`session-reaper`의 `endpoint_stale`/`not_found`, 기본 `isRouterRequestAmbiguous`)은 `unavailable`이나 이 코드에 의존하지 않습니다. 그래서 키 봉인 여부와 reaper 동작은 이전과 같습니다. 이 거부는 reaper에서 여전히 "일시적 실패"로 처리됩니다.
- **되돌리기:** 두 커밋은 서로 독립적이고 깨끗하게 revert됩니다. 장부 형식이나 저장 데이터는 바뀌지 않습니다.

## 5. 의도적으로 바꾸지 않은 동작

- 상태가 끝나지 않은 옛 기록(`accepted`, `effect_started`, `awaiting_ready`)과 `terminal_uncertain` 기록은 세션 ID나 marker가 없어도 계속 막습니다.
- `terminal_error`라도 effect marker, effect intent, durable effects, startup failure, cleanup 증거, `effect_started` 이력 중 하나가 있으면 계속 막습니다.
- 대상 세션을 기록한 옛 기록은 `terminal_ok`이든 `terminal_error`이든 계속 막습니다.
- 세션 ID가 없는 `terminal_ok` 옛 기록은 계속 막습니다. 성공한 요청은 효과가 있었을 수 있기 때문입니다.
- `session.create`의 기존 예외(`ignoreFinalRows`), spawn anchor·attestation 제외, 정확한 옛 identity의 이전·재생·충돌 판정은 바뀌지 않았습니다.
- 세션 대상이 없는 요청은 바뀌지 않았습니다. `session.fork`와 `sessionId` 없이 cwd/sessionPath만 준 delete는 `sessionTarget`이 없으므로 이런 기록이 있으면 지금처럼 거부됩니다. 사고 기록 재생에서도 확인했습니다(`fences without session target: true`). 이번 범위 밖입니다.
- CLI의 공개 오류 분류는 바뀌지 않았습니다(`operation_failed`, 결과 확실성과 재시도 가능성은 `unknown`, 진단 코드 첨부). 이미 진단을 노출하고 있어서 테스트만 추가했습니다.
- coordinator의 `close_refused` 등 다른 broker 코드가 `unavailable`로 바뀌는 동작은 그대로입니다.

## 6. coordinator 접속이 자동 종료를 막는 문제 (요청 4) — 구현하지 않음, 이유

**지금 어떻게 동작하는가 (코드로 확인함):**
- coordinator는 `new SessionRouter({ agentDir, deps })`를 만들 때 `observer`, `sessionIds`, `attachFilter`를 하나도 지정하지 않습니다(`server.ts` `createCoordinatorMcpServer`). 그래서 router가 reconcile할 때마다 broker index의 **모든 live 세션**에 일반 클라이언트로 접속합니다(`session-router.ts`의 live 필터).
- 세션 호스트의 30분 자동 종료는 "요청하는 클라이언트(demand) 수"를 기준으로 합니다(`commands/sdk.ts` `watchSessionHostClientAttachment`, `lifecycle.ts` `sessionHostAttachedClients`). 이 수에서 빠지는 것은 `session_host_observer_v1` 능력으로 접속한 소켓뿐입니다(`sdk/bus/index.ts`의 `observerClients`).

**작은 변경안 두 가지와, 각각이 안전하지 않은 이유:**

1. **coordinator router를 `observer: true`로 만들기** (한 줄 변경)
   - coordinator가 **직접 관리하는** 세션의 호스트도 coordinator를 demand로 세지 않게 됩니다. `gjc_coordinator_start_session`으로 만든 세션이나 등록된 세션은 coordinator가 유일한 클라이언트인 경우가 많습니다. 이런 세션이 마지막 turn 뒤 30분이 지나면 스스로 종료됩니다. 그러면 Hermes가 같은 `session_id`로 다음 delegate를 보낼 때 `endpoint_stale` / `session_not_live`로 실패합니다. `docs/hermes-mcp-bridge.md`는 `session_id`를 재사용하는 흐름과, 사용자가 등록한 비-ephemeral 세션이 계속 유지되는 것을 전제로 합니다. 그래서 이 변경은 제품 동작을 깨는 회귀입니다.
   - `observer`는 `turn_stream`도 함께 켭니다. 그러면 coordinator가 다른 호출자가 소유한 turn의 스트림 프레임까지 모든 세션에서 받게 됩니다. coordinator 프레임 처리에 이런 프레임이 미치는 영향은 이번 범위에서 검증할 수 없습니다.
2. **`attachFilter`로 coordinator가 관리하는 세션에만 접속하기** (보고서의 대안)
   - `attachFilter`는 동기 함수 `(sessionId) => boolean`입니다. 반면 coordinator의 소유 정보는 디스크의 namespace 기록(`projections/sessions/*.json`, 레지스트리)에 있습니다. 이 정보는 여러 coordinator 프로세스가 함께 쓰고, start/register/stop/복구 경로에서 비동기로 바뀝니다. 필터를 정확하게 만들려면 디스크와 항상 일치하는 메모리 소유 캐시가 필요합니다. 그 캐시는 시작할 때 채우고, start·register·stop·복구마다 갱신하고, 다른 프로세스가 바꾼 것도 반영해야 합니다. 또 start_session 흐름에서 세션 기록이 쓰이기 전에 첫 접속이 필요한지도 확인해야 합니다. 이것은 "작은 변경"이 아니라 소유권 경계를 새로 설계하는 일입니다. 필터가 잘못되면 관리 세션에 접속하지 못해 delegate가 `endpoint_stale`로 실패합니다.

**영향과 대신 할 일:**
이번 수정 이후에는 Fleet이 끝난 세션을 명시적으로 닫을 수 있습니다(`sdk session close --if-idle`, coordinator `stop_session`). 그래서 자원 반환이 자동 종료에 기대지 않아도 됩니다. 근본적으로 고치려면 별도 작업으로 다음을 해야 합니다. coordinator가 관리 세션만 demand 클라이언트로 붙고 나머지는 observer로 붙도록 router를 둘로 나누거나, 소유 캐시 기반의 `attachFilter`를 설계하고 테스트하는 것입니다. 이번에는 코드를 바꾸지 않았습니다.

---

## 7. 배포 후 기대 동작 (참고, 실행하지 않음)

새 broker를 배포하고 다시 시작하는 것은 운영 결정입니다. 그 뒤 mini/HOMEPC처럼 이런 3줄이 있는 노드에서는 `gjc sdk session close <id> --if-idle --idempotency-key <키> --json`이 fence를 통과해 호스트까지 전달됩니다. coordinator `stop_session`도 같은 키로 처리됩니다. 정말로 모호한 옛 기록이 남은 노드에서는 CLI가 `lifecycle_legacy_history_ambiguous`를, coordinator가 `close_failed` / `detail: "legacy_lifecycle_ambiguous"`를 보여 줍니다. Fleet은 이 두 신호를 "재시도하지 말고 운영자에게 넘길 것"으로 다루면 됩니다.
