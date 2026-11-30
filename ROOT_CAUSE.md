# ROOT_CAUSE — 끝난 Fleet 작업의 GJC 세션이 닫히지 않는 문제 (mini 노드)

조사 일시: 2026-11-12 18:17–18:30 KST · 조사 노드: 이 Mac(mini) · 실행 바이너리: CLI `0.19.3-dev-73c424054`, broker/session-host `0.19.3-dev-897b4f902`

## 1. 결론

**이 노드에서는 세션 닫기 요청이 세션까지 가지도 못합니다. 앞 단계인 broker(세션들을 관리하는 GJC 상주 프로세스)가 모든 요청을 거부합니다.**

broker는 작업 기록 장부(`~/.gjc/agent/sdk/lifecycle-ledger.jsonl`, "lifecycle ledger")를 보고 요청을 받을지 정합니다. 이 장부에 **2026-08-14에 생긴 오래된 형식의 실패 기록 3줄**이 남아 있습니다. 당시 `models.yml` 프로필을 읽지 못해서 실패한 `session.create` 요청들입니다. 이 3줄에는 "어느 세션에 대한 요청이었는지"가 적혀 있지 않습니다. 그래서 broker는 "닫으려는 세션과 관련된 기록일 수도 있다"고 판단합니다. 그 결과 **특정 세션을 대상으로 하는 요청(close, close --force-retire-stale, retire, resume, delete)을 대상과 관계없이 전부 `legacy_lifecycle_ambiguous`로 거부합니다.**

- 새 세션을 만드는 요청(`session.create`)은 이 검사에서 빠지도록 코드가 짜여 있습니다. 그래서 세션은 계속 만들어지는데 닫히지는 않습니다. 살아 있는 세션 프로세스가 계속 쌓이는 이유입니다.
- 장부에 마지막으로 기록된 `session.close`는 **2026-09-23**입니다. 그 뒤로 이 노드에서는 close가 한 번도 접수되지 않았습니다.
- CLI의 `operation_failed / outcomeCertainty unknown`과 coordinator의 `tool_refused:close_failed`, `tool_refused:unavailable`은 **같은 거부**입니다. 단지 각 계층이 원인 코드를 다르게 덮어써서 다르게 보일 뿐입니다.
- 세션 호스트 프로세스는 정상입니다. 살아 있고, 좀비 상태가 아니고, 작업 없이 쉬고 있습니다(idle). 잠금 파일이 막고 있는 것도, 접속 주소(endpoint)가 없어진 것도, 시간 초과도, 권한(state root/소유권) 문제도 아닙니다.
- 세션이 저절로 꺼지지도 않습니다. 원래 GJC 세션은 접속한 클라이언트가 30분 동안 없으면 스스로 종료합니다. 그런데 이 노드의 Hermes relay coordinator(`gjc mcp-serve coordinator`, pid 5738)가 Fleet 세션 전부에 "사용 중인 클라이언트"로 접속해 있어서 이 자동 종료가 일어나지 않습니다.

**분류:** 주원인은 **GJC 결함**입니다(장부 검사가 지나치게 보수적임). 2차 GJC 결함이 두 가지 있습니다. 거부 원인을 숨기는 오류 변환과, 관리 권한도 없는 coordinator가 세션 수명을 붙잡는 접속입니다. 계기는 **환경**입니다(8월 14일 `models.yml` 프로필 장애가 남긴 기록). Fleet의 사용법은 틀리지 않았습니다. 다만 Fleet은 이 거부를 "잠깐 실패, 다시 시도"로 다루고 있어서 증상을 키웁니다.

**지금 바로 쓸 수 있는 공식(GJC 지원) 방법은 이 노드에 없습니다.** close, retire, coordinator stop, force 옵션이 모두 같은 검사에 막힙니다. 임시 방법은 6절에 있습니다(운영자가 직접 판단해서 실행). 이 조사에서는 실행하지 않았습니다.

---

## 2. 무엇이 실패하는가 (코드 경로)

출처: `~/.worktrees/gajae-code/windows-exact-remove-delete-share`. 두 커밋 `897b4f902`와 `73c424054`를 `git archive`로 /tmp에 풀어서 읽었습니다. 두 커밋 사이에 `src/sdk`와 `src/coordinator-mcp`의 차이는 0줄입니다. 이 체크아웃의 HEAD에서도 `lifecycle-ledger.ts`는 바뀌지 않았습니다.

1. CLI `gjc sdk session close <id> --if-idle`
   → `src/sdk/cli/session-cli.ts:2541-2593`: session.list로 endpoint 권한을 확인한 뒤 broker에 `session.close`를 보냅니다.
2. Broker `#handleRequest` (`src/sdk/broker/broker.ts`)
   - 5573-5576: `ifIdle`이 **아닌** close이면서 대상이 `session.spawn`으로 만든 자식 세션이면, 장부 검사를 하기 **전에** 닫습니다. Fleet 세션은 `session.create`로 만든 것이라 해당하지 않습니다.
   - 5794-5803: `this.ledger.hasLegacyIdentity(spawnClaims, { ignoreFinalRows: operation === "session.create", sessionTarget })`가 참이면 **`return error("legacy_lifecycle_ambiguous", …)`**.
   - 5876: `ledger.begin(...)`(장부 기록 시작)은 이 검사보다 **뒤에** 있습니다. 그래서 거부된 close는 장부에 한 줄도 남지 않습니다.
3. 장부 검사 (`src/sdk/broker/lifecycle-ledger.ts:840-861`, 보조 함수 134-139)
   - `operationKey`가 없는 옛 형식 기록 중에서 spawn 기록이 아닌 것을 봅니다. 그 기록이 끝난 상태(`terminal_ok`/`terminal_error`)이면서 **다른 세션 ID가 적혀 있을 때만** 무관하다고 보고 통과시킵니다(`unrelatedTerminal`).
   - 세션 ID가 **아예 없는** 끝난 기록은 무관하다는 것을 증명할 수 없다고 보고 계속 막습니다. 이 동작은 커밋 `36ecd2be52`(2026-10-13)의 주석에 명시돼 있습니다: "Terminal rows recording the target **or no session** … keep the fence".
   - `session.create`는 `ignoreFinalRows` 때문에 끝난 기록을 전부 무시합니다. 그래서 create만 통과합니다.
4. 오류가 덮어써지는 경로
   - CLI `session-cli.ts:280-318` `lifecyclePublicFailure`: 위 코드를 `operation_failed`, proof `unknown`으로 바꾸고, 진단 코드 `lifecycle_legacy_history_ambiguous`를 붙입니다.
   - Coordinator `src/coordinator-mcp/server.ts:5322-5324` `publicErrorCode`: `legacy_lifecycle_ambiguous`가 `PUBLIC_ERROR_MESSAGES`(1267) 목록에 없어서 **`unavailable`로 바뀝니다**. stop 경로(6624-6660)와 deletion-intent 복구 경로(6335-6346, 6378-6386)는 이것을 `{reason:"close_failed", detail:"unavailable"}`로 반환합니다. Fleet에는 `tool_refused:close_failed` / `tool_refused:unavailable`로 보입니다.
5. 참고: 검사를 통과했다고 가정하면 `--if-idle` close는 `lifecycle.ts:7660-7884`로 진행됩니다. 호스트 endpoint에 연결(2초) → 호스트에 `session.close` 전달 → 종료를 기다림. 연결에 실패하면 `--if-idle`에서는 신호를 보내지 않고 `close_refused`로 끝납니다(7826-7827). 이 노드에서는 이 단계까지 가지 않습니다.

## 3. 증거

### 3.1 재현 (허용 범위: 목록에 있는 세션마다 close 1회, `--if-idle`, 새 키)

```
# 실험 1 — 18:22:01 KST, 소요 1.1초
GJC_SDK_BROKER_AUTOSTART=0 gjc sdk session close 53c91570-48a3-48b3-980d-70877629a748 --if-idle --idempotency-key rc-probe-20261112T182201-53c91570 --json
→ exit 1
{"error":{"code":"operation_failed","retryability":"unknown","outcomeCertainty":"unknown",…},
 "diagnostics":[{"code":"lifecycle_legacy_history_ambiguous",
   "message":"The broker refused admission because legacy lifecycle history cannot prove this target is unrelated. This request was not dispatched; … Do not edit the ledger, force deletion, or retry with another key; …"}]}
ledger lines before: 9491 after: 9491

# 실험 2 — 18:27:29 KST, 소요 1초 미만 (stop 요청을 한 적이 없는 세션)
GJC_SDK_BROKER_AUTOSTART=0 gjc sdk session close 064bd20d-10a5-4302-abcf-8ac92e6f63cf --if-idle --idempotency-key rc-probe-20261112T182729-064bd20d --json
→ exit 1, operation_failed / unknown / diagnostics ['lifecycle_legacy_history_ambiguous']
ledger lines before: 9491 after: 9491
```

실험 직후 `gjc sdk session list --scope all --json`에서 목록의 다섯 세션은 모두 `live=true`, `activity.state=idle`, pid가 바뀌지 않았습니다. close 시도는 위 두 번뿐입니다. 나머지 세 세션(122cedb6, 228098d8, d9e4c9cd)에는 close를 보내지 않았습니다. 사용자가 실행한 `--idempotency-key fleet-return-bd4de368-53c91570` 응답도 같은 모양이었습니다(`operation_failed` / `unknown`).

읽기 전용 명령 하나는 인자 오류로 실패했습니다. `gjc sdk session status <id> --json`(53c91570, 064bd20d)은 0.04초 만에 `usage`(인자 오류)로 끝났습니다. 그래서 세션 상태는 `session list --scope all` 결과로 확인했습니다. 인자 없이 `gjc sdk session list --json`을 실행하면 이 workspace가 Git 저장소가 아니라는 이유(`sdk_scope_requires_repository`)로 실패합니다.

### 3.2 장부: 거부를 일으키는 3줄 (해시는 앞부분만 표기)

`~/.gjc/agent/sdk/lifecycle-ledger.jsonl` (9491줄, 기록 ID 2221개):

| 줄 | 시각(KST) | identity | 상태 | 응답 |
|---|---|---|---|---|
| 124-125 | 2026-08-14 13:33:23 | `81809c38ee99…` | accepted → terminal_error | `model_profile_registry_error` (requestedProfile `codex-medium`, availableProfiles []) |
| 145-146 | 2026-08-14 17:50:46 | `410171311c58…` | accepted → terminal_error | 같음 (`codex-pro`) |
| 164-165 | 2026-08-14 20:56:53 | `05da89666c33…` | accepted → terminal_error | 같음 (`ocx-codex-pro`) |

- 세 기록 모두 `operationKey`, `fingerprint`, `intendedSessionId`, `resultSessionId`, **`effectMarker`가 없습니다**. 실제 작업이 시작됐다면 `effect_started` 줄이 있어야 하는데 그것도 없습니다. 작업이 시작되기 전에 실패했다는 뜻이고, 어떤 세션에도 영향을 주지 않았습니다.
- 다른 옛 형식 기록 101개는 거부에 관여하지 않습니다. `accepted` 68개는 모두 `spawn-authority.jsonl`의 현재 claim 69개 안에 있어서 제외됩니다(`broker.ts:5796`, `spawn-authority.ts:723`). 나머지 33개(`terminal_ok` 30, `terminal_error` 3)는 다른 세션 ID가 적혀 있어서 무관하다고 판정됩니다.
- 판정 코드를 그대로 옮긴 읽기 전용 스크립트(부록 A)를 돌린 결과, **목록의 다섯 세션 모두 위 3줄 때문에 FENCED(거부)** 로 나왔습니다. `session.create`는 같은 3줄을 무시하므로 통과합니다.
- 장부의 `session.close` 기록: accepted 863, terminal_ok 662, terminal_error 164, terminal_uncertain 37. **마지막 기록은 2026-09-23 10:27** (`coordinator-reap:9dc6b27c…`, endpoint_stale)이고, 오늘 기록은 0줄입니다. 같은 기간 `session.create`는 오늘도 정상으로 기록됐습니다(마지막 18:17:47 terminal_ok).

### 3.3 세션 호스트 프로세스 상태

```
ps -o pid,ppid,stat,lstart,etime,rss,command -p 50881,62965,62971
50881 73193 Ss Thu Nov 12 13:22:46  04:56:15 155792 …/0.19.3-dev-897b4f902/gjc sdk session-host-internal
62965 73193 Ss Thu Nov 12 13:27:41  04:51:20 117456 …
62971 73193 Ss Thu Nov 12 13:27:41  04:51:20 105696 …
```
- 부모 프로세스는 broker(pid 73193, 2026-11-11 11:28부터 실행 중, runtime 897b4f902)입니다. 상태 `Ss`는 정상적으로 대기 중이라는 뜻이고, 좀비가 아닙니다.
- 자식 프로세스는 언어 서버입니다. 62965와 62971은 각각 `typescript-language-server`와 `marksman`을 하나씩 거느리고 있고, 50881은 자식이 없습니다. 호스트 하나가 차지하는 메모리(RSS)는 약 105-155 MB이고, 언어 서버가 그 위에 더해집니다.
- 이 노드 broker 목록 전체: 305행 중 live 25(idle 24, active 1). 그중 Fleet workspace에 속한 것이 16이고, 1시간 넘게 idle인 것이 12입니다. live 행 25개의 pid는 모두 실제로 실행 중인 `session-host-internal`입니다.
- `gjc-2026-11-12.log`에서 53c91570 / pid 62971은 13:31~13:35에 router의 "has not answered their initial replay" 경고 목록에 있었습니다. 그러나 그 뒤 호스트의 heartbeat는 계속 갱신됐습니다(`lastHeartbeatAt` 최신). 그리고 거부가 broker 안에서 1초 만에 나기 때문에, 호스트가 응답하는지 여부는 이번 실패와 관계가 없습니다.

### 3.4 잠금, 권한, endpoint, 시간 초과는 원인이 아님

- Coordinator 투영 잠금 `…/mini-coordinator/v1/ns1_f19a…/projections/session-states/53c91570….json.lock.transition.owner`의 내용은 `{"pid":1,…,"token":"<REDACTED>","released":true}`입니다. 잠금은 이미 풀려 있습니다.
- broker 목록에 각 세션의 locator(`stateRoot = <workspace>/.gjc/state`), endpointGeneration, pid가 제대로 있습니다. 호스트는 endpoint 포트에서 대기(LISTEN) 중입니다(예: 62971 → 127.0.0.1:53765).
- 거부는 broker 안에서, 세션 ID 외의 정보를 보기 전에 일어납니다. 호출자가 CLI든 coordinator든, state root가 무엇이든 결과는 같습니다. 응답 시간은 약 1초로, 시간 초과 때문에 끊긴 것이 아닙니다.

### 3.5 coordinator stop_session도 같은 원인으로 실패함

- Fleet coordinator 상태 `/Volumes/Data/dev/gjc-fleet/.local/thread-clawhip-1569213398762131521/mini-coordinator/v1/ns1_f19a9e3cd319e5e1e93168a3f6f6e457/namespace-registry.v1.json`의 `deletions`는 4건이고 **전부 `phase: "intent"`** 입니다(228098d8, 122cedb6, 53c91570, 그리고 목록 밖의 e9ad4bf3). 목록 세션들의 transaction 기록에는 `gjc_coordinator_stop_session` 작업이 `remote_started` 상태로 남아 있습니다(53c91570: 09:17:00Z = 18:17 KST에 다시 시도됨).
- deletion intent가 생긴 뒤의 stop은 `recoverIntentDeletion`(server.ts:6307-6350) 경로로 들어갑니다. 이 경로는 같은 키 `coordinator-reap:<id>:<incarnation>`로 broker close를 다시 보내고, 같은 거부를 받고, `close_failed`/`unavailable`를 반환합니다. 장부에 이 키로 된 close 기록이 0줄이라는 점이 broker가 요청을 받지 않았다는 증거입니다.
- 같은 날 로그에 `session-reaper: failed to reap <id>: close_failed`가 **25,128회** 찍혔습니다. 다른 coordinator 네임스페이스의 47개 세션이 약 2.5분마다 반복 실패한 것입니다. 이 실패들도 장부에 close 기록을 남기지 않았으니 같은 거부로 보입니다.

### 3.6 세션이 저절로 꺼지지 않는 이유

- 호스트의 자동 종료 감시(`src/commands/sdk.ts:287, 331-370`): "사용 중인(demanding)" 클라이언트가 0인 상태가 30분 이어지면 `detached_idle`로 스스로 종료합니다.
- `lsof`로 보면 Fleet 호스트 5개(50881, 62965, 62971, 84004, 48116)에 각각 클라이언트 2개가 접속해 있습니다.
  - pid **5738** `gjc mcp-serve coordinator`: Hermes clawhip-relay coordinator. 2026-11-11 10:14부터 실행 중이고, `GJC_COORDINATOR_MCP_STATE_ROOT=~/.hermes/.gjc/state/coordinator-mcp`, `WORKDIR_ROOTS=/Users/jerome/dev:/Users/jerome/Workspace/dev`, `MUTATIONS=`(변경 권한 없음)입니다.
  - pid 73183 `gjc notify daemon-internal`.
- coordinator의 router는 `new SessionRouter({ agentDir, deps })`(server.ts:3445)로 만들어지고 `observer` 옵션이 없습니다. 이 경우 router는 "사용 중인" 클라이언트로 계산됩니다(`sdk/router/session-router.ts:297-298`). 그래서 이 coordinator는 Fleet 세션을 관리할 권한이 없는데도(로그: "skipped an unauthorized session … coordinator_workdir_outside_allowed_roots" 7,062회) 모든 호스트를 살려 둡니다. 실제로 호스트들은 30분을 훨씬 넘겨 약 5시간째 idle입니다.
- notify daemon이 observer(사용 중으로 계산되지 않는 클라이언트)인지는 확인하지 못했습니다. telegram attachment router는 `observer: true`입니다(`telegram-daemon.ts:5278-5280`).

### 3.7 일부 stop이 성공한 이유

- **이 노드에서는 오늘 성공이 0건입니다.** 장부에 close 기록이 없고, coordinator deletion 4건이 모두 `intent`에 멈춰 있습니다.
- 그러므로 Fleet이 집계한 성공 6건은 장부에 이런 3줄이 없는 **다른 노드**에서 나왔다고 봐야 합니다. 그 밖의 가능성은 이미 끝난 deletion을 다시 보고한 경우(server.ts 6403-6425)나, 세션이 spawn 자식이라 장부 검사 전에 닫힌 경우(broker.ts:5573-5576, `ifIdle` 아닐 때만)입니다. 다른 노드는 이번 조사 범위 밖이라 **확인하지 않았습니다.** 부록 A 스크립트를 각 노드의 agent dir에 돌리면 바로 판별됩니다.
- `transport_exited`는 Fleet과 coordinator 사이 MCP 연결 쪽의 증상으로 보이며 이번 조사로 확인하지 못했습니다. 이 노드에서는 Windows 노드용 coordinator(pid 15031/16052, `C:\Users\Administrator\fleet-verification-…`)가 짧게 떴다 사라지는 모습이 보였습니다.

## 4. 분류

| 항목 | 분류 | 근거 |
|---|---|---|
| 작업 시작 전에 실패한 옛 `terminal_error` 기록(세션 ID 없음)이 모든 세션 대상 요청을 영구히 막음 | **GJC 결함 (주원인)** | 작업이 시작되지 않았다면 효과도 없으므로 대상과 관계있을 수 없음. 그런데 `unrelatedTerminal`이 세션 ID 유무만 봄 |
| CLI가 `legacy_lifecycle_ambiguous`를 `operation_failed/unknown`으로, coordinator가 `unavailable`로 바꿈 | GJC 결함 (진단 방해) | session-cli.ts:280-318, server.ts:5322-5324 |
| 관리 권한이 없는 coordinator가 "사용 중인" 클라이언트로 모든 호스트에 접속해 자동 종료를 막음 | GJC 결함 + 환경 | server.ts:3445, lsof 결과 |
| 8월 14일 `models.yml` 프로필 장애 | 환경 (계기) | 장부 줄 124-165 |
| Fleet이 fence 거부를 재시도할 수 있는 실패로 다루고, 세션 수 상한 없이 새 세션을 계속 보냄 | Fleet 개선 필요 (오용은 아님) | 문서화된 `--if-idle` 사용법과 새 키 사용은 올바름 |

## 5. 수정 제안 (최소 범위)

### GJC

1. **`src/sdk/broker/lifecycle-ledger.ts` `hasLegacyIdentity`**: 기록 이력 전체가 `accepted → terminal_error`이고 `effectMarker`가 없는 기록(작업 시작 전에 실패했음이 증명된 기록)은 세션 대상 요청을 막지 않게 합니다.
   ```ts
   const unrelatedTerminal = (entry) => {
     if (!target || !terminal(entry.state) || target.keyReuseIdentities.has(entry.identity)) return false;
     if (entry.state === "terminal_error" && entry.effectMarker === undefined) return true; // 작업 시작 전 실패 = 효과 없음
     const sessionIds = recordedSessionIds(entry);
     return sessionIds.length > 0 && !sessionIds.includes(target.sessionId);
   };
   ```
   - 키를 다시 쓴 경우의 판정(`keyReuseIdentities`)과 정확한 legacy identity의 처리(broker.ts:5781-5793)는 이 검사보다 먼저 일어납니다. 따라서 같은 키로 효과가 두 번 나는 일은 생기지 않습니다.
   - 회귀 테스트 위치: `test/sdk-lifecycle-idempotency-*.test.ts`. 시나리오는 "세션 ID와 effectMarker가 없는 legacy terminal_error 행 + 다른 세션 close → 통과", "같은 행 + effectMarker 있음 → 계속 거부"입니다.
   - 판단 근거가 응답 내용이 아니라 장부 줄 자체여서 운영자가 따로 증명할 것이 없습니다. 대안으로 `attest-spawn-anchors`와 비슷한 운영자용 명령(이런 행을 효과 없음으로 인정하는 명령)을 만들 수도 있지만, 위 수정이 더 작습니다.
2. **진단 보존**: coordinator `PUBLIC_ERROR_MESSAGES`에 `legacy_lifecycle_ambiguous`(그리고 `close_refused`)를 추가해서 `detail`에 원래 코드가 남게 합니다. CLI는 이미 진단 코드를 붙이고 있으니 유지합니다.
3. **수명 붙잡기 해소**: coordinator router를 `observer: true`로 만들거나, router가 그 coordinator가 관리하는 세션에만 접속하게 합니다. 지금은 관리 권한이 없는 세션도 30분 자동 종료를 영원히 미룹니다.

### Fleet

1. `diagnostics[].code == "lifecycle_legacy_history_ambiguous"`(CLI)이거나 `close_failed` + `detail:"unavailable"`(coordinator)가 오면, **그 노드를 "return_blocked: broker legacy fence"로 표시하고 재시도를 멈춥니다.** 키를 새로 바꿔도 결과는 같습니다. 또한 오류의 `diagnostics`를 포함한 JSON 전체를 저장합니다.
2. 노드마다 live 세션 수에 상한을 둡니다. 닫기가 막힌 노드로는 새 작업을 보내지 않습니다(HOMEPC 같은 노드의 새 프롬프트 시간 초과 완화).
3. 끝난 세션은 `session raw query`로 계속 조회하지 않습니다. CLI router가 접속할 때마다 호스트의 자동 종료 대기 시간이 다시 시작됩니다(session-cli.ts:565-568 주석).

## 6. 운영자 절차

### 6.1 지금 공식 경로로 되는가? — 안 됩니다 (확인함)

`sdk session close`(`--if-idle` 유무와 관계없이), `close --force-retire-stale`, `sdk session retire`(= `session.reconcile_uncertain`), `delete`, 그리고 coordinator `stop_session`(force 포함)은 모두 broker.ts:5795의 같은 검사를 지납니다. GJC가 보여주는 진단 메시지도 "장부를 고치지 말고, 강제 삭제하지 말고, 다른 키로 재시도하지 말라"고 안내합니다. **장부(`lifecycle-ledger.jsonl`)를 직접 고치면 안 됩니다.**

### 6.2 임시 절차 — 운영자가 판단해서 실행 (이번 조사에서는 실행하지 않음, 소스로만 검증)

broker는 `--if-idle`이 아닌 close에서 호스트에 연결할 수 없으면 신원을 확인한 호스트 프로세스에 **SIGTERM**을 보냅니다(`lifecycle.ts:7825-7838`). 호스트는 SIGTERM을 받으면 close와 같은 정리 절차(`requestSessionStop`)를 밟고 exit 0으로 끝납니다(`commands/sdk.ts:1505-1515`). 아래 절차는 broker가 직접 하는 이 동작을 운영자가 손으로 하는 것입니다. 세션마다 한 번에 하나씩 진행합니다.

1. 지금 상태를 다시 확인합니다(읽기 전용).
   `GJC_SDK_BROKER_AUTOSTART=0 gjc sdk session list --scope all --json`
   대상 행이 `live:true`, `activity.state:"idle"`인지 보고 `pid`를 기록합니다.
2. 그 pid가 정말 그 세션의 호스트인지 확인합니다.
   `ps -o pid,ppid,stat,lstart,command -p <pid>`
   다음을 모두 만족해야 합니다: 명령이 `gjc sdk session-host-internal`, 부모가 broker pid(현재 73193, `~/.gjc/agent/sdk/broker.json`의 `pid`), 시작 시각이 목록의 `hostIncarnation` 앞부분(`darwin:<시작 epoch초>:…`)과 일치.
   또 coordinator 투영 `…/projections/session-states/<id>.json`의 `state`가 `completed`이고 `current_turn_id`가 null이어야 합니다. 그리고 Fleet DB에서 결과 회수가 끝났는지 확인합니다.
3. `kill -TERM <pid>` 한 번만 보냅니다. SIGKILL은 쓰지 않습니다.
4. 결과를 확인합니다. 1단계 목록에서 해당 행이 `live:false`가 되고, `ps -p <pid>`가 비어 있어야 합니다. 언어 서버 자식들도 함께 사라졌는지 `pgrep -P <pid>`로 봅니다.
5. 남는 부작용: 이 노드의 coordinator deletion intent(위 4건)는 `intent`에 그대로 남습니다. coordinator stop은 GJC가 고쳐질 때까지 계속 `close_failed`를 반환합니다. Fleet은 "broker 목록에서 `live:false`"를 자원 반환의 근거로 삼아야 하고, coordinator stop의 성공 여부에 기대면 안 됩니다.

같은 상황인 다른 노드(HOMEPC 등)는 먼저 부록 A로 거부 여부를 확인합니다. 거부되지 않는 노드라면 정상 절차인 `gjc sdk session close <id> --if-idle --idempotency-key <새 키> --json`으로 닫으면 됩니다.

### 6.3 근본 해결 후

GJC 5.1 수정을 배포한 뒤 broker를 다시 시작하는 것은 운영 결정입니다. 그 뒤에는 `--if-idle` close와 coordinator stop이 장부에 정상 기록되며 동작해야 합니다. 멈춰 있는 deletion intent는 다음 stop/reaper 실행 때 같은 키로 처리될 것입니다.

---

## 부록 A — 노드별 거부 여부 확인 (읽기 전용, `/tmp/rc/fence-check.py`)

`python3 fence-check.py <agentDir> <sessionId>...`. Windows에서는 agentDir를 `%USERPROFILE%\.gjc\agent`로 줍니다.

```python
import json, sys, os
agent = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/.gjc/agent")
by = {}
for line in open(f"{agent}/sdk/lifecycle-ledger.jsonl", encoding="utf-8"):
    try: d = json.loads(line)
    except Exception: continue
    by[d["identity"]] = d
claims = set()
try:
    for line in open(f"{agent}/sdk/spawn-authority.jsonl", encoding="utf-8"):
        try: c = json.loads(line).get("claim", {})
        except Exception: continue
        if isinstance(c, dict) and isinstance(c.get("lifecycleIdentity"), str): claims.add(c["lifecycleIdentity"])
except FileNotFoundError: pass
try: attested = set(json.load(open(f"{agent}/sdk/lifecycle-ledger.spawn-anchor-attestation.json"))["identities"])
except Exception: attested = set()
terminal = lambda s: s in ("terminal_ok", "terminal_error")
def fencing(target):
    out = []
    for d in by.values():
        if "operationKey" in d or d.get("spawnAnchor") is True or d["identity"] in attested or d["identity"] in claims: continue
        sids = [x for x in (d.get("intendedSessionId"), d.get("resultSessionId")) if x]
        if terminal(d["state"]) and sids and target not in sids: continue
        out.append(d)
    return out
for sid in sys.argv[2:]:
    f = fencing(sid)
    print(sid, "FENCED" if f else "admissible", [(x["identity"][:12], x["state"], (x.get("response") or {}).get("error", {}).get("code")) for x in f])
```
mini에서의 결과: 122cedb6, 228098d8, 53c91570, d9e4c9cd, 064bd20d → 모두 `FENCED [81809c38ee99, 410171311c58, 05da89666c33 : terminal_error model_profile_registry_error]`.

## 부록 B — 지킨 제약

- close 시도는 2회(53c91570, 064bd20d)이며 두 번 모두 `--if-idle`과 새 키를 썼습니다. 나머지 목록 세션에는 읽기 전용 조회만 했습니다.
- 프로세스 종료, 잠금/상태 파일 삭제, broker 재시작, 서비스 변경, Fleet DB 쓰기, push/배포를 하지 않았습니다. 소스 체크아웃은 `git archive`로 /tmp에 풀어서 읽기만 했습니다.
- 비밀값을 가렸습니다. broker.json의 token과 잠금 owner token은 이 문서에 넣지 않았습니다.
- 작업 파일은 `/tmp/rc/`에 있습니다(`exp1.txt`, `exp2.txt`, `fence-check.py`, `ledger*.txt`, `reaper.txt`, `lsof.txt`, `coord53.txt`, `coordreg.txt`).
