# 독립 재검토 — VERDICT: CLEAN

요청된 수정 후보와 패치를 독립 복사본에서 재검토했습니다. 앞선 HIGH 1건과 MEDIUM 2건은 모두 차단되었고, 이번 검토에서 재현 가능한 추가 결함은 발견하지 못했습니다. 이는 실제 원격 노드의 상태나 모든 가능한 공격에 대한 보증은 아닙니다.

## 입력·동일성

- 구현자: `59fd5aea-3c81-40e7-96a2-38330c636b93-faf2ec08-9d78-4515-9417-80846696a925`. RESULT.md, 전달 패치, corrected-candidate, evidence의 실행 receipt와 최종 test 로그를 읽었습니다.
- 첫 검토: `db166d99-3d10-413a-8a15-983cb8c5e611-3e2fa247-cc41-49fa-adec-ea5f0aefa0d8`. REVIEW.md와 review.json을 확인했습니다.
- `/tmp/homepc-correction-package.tar.gz` 직접 계산 SHA256: `96a4a34eab1c7d2b621d5ccd580233f4185000d13bb9241009bc1a5ebf6eee91` — 지정 값과 일치.
- 전달 패치 직접 계산 SHA256: `4c07f9b420560d4ad0376f9db4f16003d1180096a87651859500ba0086d27292`.
- 압축의 corrected-candidate를 본 작업공간의 `base/`와 `patched/`로 일반 복사했습니다. 실제 apply는 OS 임시 디렉터리의 git fixture에서 수행했습니다. `git apply --check`와 `git apply` 모두 exit 0. 그 결과를 `.git` 없이 patched로 복사했습니다. 구현자의 corrected-candidate와 모든 복원 파일 바이트 비교에서 차이 0개였습니다(`copy-proof.json`).
- 최초 본 작업공간 하위에서 git apply는 상위 git 경로 필터 때문에 13개 파일을 모두 skip했습니다. 이 결과를 적용 성공으로 취급하지 않고 OS temp fixture에서 다시 적용·바이트 검증했습니다. 초기 Python extractall filter 옵션도 설치 Python에서 지원되지 않아 실패했으며, 절대경로·상위경로·링크 금지 검사를 수행한 후 추출했습니다.

## 실제 실행

실행 파일은 전부 `/Users/jerome/.bun/bin/bun`입니다. 전체 gate는 검토자 추가 테스트를 넣기 **전**, 전달 패치와 같은 소스로 실행했습니다.

| 복사본 | 명령 | exit | 집계 |
|---|---|---:|---|
| corrected base | `bun test test` | 0 | 381 pass / 11 skip / 0 fail; 392 tests, 32 files, 3668 assertions |
| corrected base | `bun run build` | 0 | index/cli/node 번들 성공 |
| patched | `bun test test` | 0 | 424 pass / 11 skip / 0 fail; 435 tests, 34 files, 3844 assertions |
| patched | `bun run build` | 0 | index/cli/node 번들 성공 |
| patched | `bun test patched/test/reviewer-rejection-probes.test.ts` (workspace root에서 실행) | 0 | 3 pass / 0 fail; 7 assertions |
| patched | `bun test test/independent-rereview.test.ts test/reviewer-rejection-probes.test.ts test/archive-security.test.ts` | 0 | 48 pass / 0 fail; 181 assertions |

마지막 명령은 independent 파일이 archive.test fixture를 import하므로 해당 파일의 등록 테스트도 실행합니다. 48개를 모두 새 독립 테스트라고 세지 않습니다. 새 독립 시나리오는 2개입니다. 원래 세 거절 프로브는 구현자 evidence의 파일을 복사하되 이전 Store import만 본 검토자의 `base/src/store`로 바꿨습니다. 전체 실행 로그는 `base-test.log`, `base-build.log`, `patched-test.log`, `patched-build.log`, exit는 `runs.json`에 있습니다.

## 공격·요구사항 확인

| 항목 | 결과와 근거 |
|---|---|
| F1 위조 liveness | 원래 프로브가 직접 만든 fresh empty evidence를 store.archive에 넣어도 거절·예약 유지. `src/fleet.ts:202-208,262-264`의 비공개 WeakMap 관측 토큰은 외부 evidence 객체로 생성할 수 없음. |
| 호출자 파일 | 독립 테스트에서 위조 JSON 파일을 만들고 내용을 notes로 제출해도, Fleet이 조회한 실제 fixture 응답에 live task locator가 있으면 거절. 파일 경로를 notes로 넣어도 evidence 공급원으로 사용하지 않음. notes는 감사 데이터일 뿐임. |
| Fleet 자체 조회 | `src/fleet.ts:211-264`: task.nodeSnapshot.sdkTransport를 archive 호출 중 직접 실행. 변경된 registry transport를 쓰지 않는 테스트 통과. SSH는 원격 broker autostart도 비활성화. |
| 관측 결합 | 감사 이벤트에 nodeId, Fleet capturedAt, 실제 argv command, raw stdout SHA256 기록. 독립 테스트가 fixture stdout의 SHA256을 직접 계산하여 감사 이벤트와 비교했고 일치. 토큰은 store 및 전체 task digest에 결합되고 1회 소비됨. |
| 실패·시간 | 실패 exit, oversized 응답, stale/future 시각, incomplete/partial/warnings 응답 모두 거절하고 held 유지하는 테스트 통과. 시각은 Fleet에서 조회 직전 생성하며 store에서 0~300000ms 조건 검증. |
| 살아 있는 세션 | sessionId, task/attempt 필드와 cwd 및 locator 문자열에 task/attempt 포함 검사. 원래 session 및 cwd/attempt/stateRoot/topCwd 시나리오 통과. 독립 테스트도 다른 sessionId의 live locator에 taskId가 포함되면 거절 확인. |
| 무시작·create 결과 미상 | sessionId와 create receipt 모두 없을 때 명시적 never_started 또는 create_outcome_unknown_operator_confirmed 분류 및 빈 문자열 아닌 이유가 필요. 누락/빈 이유 거절 및 감사 이유 보존 확인. |
| retired node | registry 부재 시 명시적 node_retired + 이유 필요. session/create outcome도 없으면 별도 noSessionConfirmation 필요. 테스트 통과. 이는 원격 조회 성공이 아니라 명시적인 운영자 예외임. |
| F2 nodeId | 원래 프로브와 Fleet 경로에서 누락 거절. store도 nonempty 문자열 및 일치 요구(`src/store.ts:1390`). snapshot.id 불일치도 거절. |
| F3 이전 writer | 실제 corrected-base Store가 만든 old-shape COPY DB를 patched Store가 migrate한 뒤 이전 Store 재열기 거절. 추가 독립 테스트에서 archived/migrated DB를 COPY한 뒤 실제 base Store로 markUnknown 시도도 open 단계에서 거절, 사본 phase archived 유지. `src/store.ts:279-294`는 schema v2 및 이미 열린 writer의 phase 변경 방지 trigger를 설치. 이미 열린 SQLite 연결의 되돌리기 실패 테스트도 통과. |
| 보존·예약·멱등 | 기존 tasks/operations/audit와 result 보존, archivedFrom 원래 phase/reason/result 유지. held일 때 released 이벤트 정확히 1회, 재요청에 이벤트 증가 없음. 미보유 작업 release 0회. archive 전환에 DELETE 없음(`src/store.ts:1375-1427`). |
| 활성/이력 화면 | active tasks·failed/held·pipeline 집계에서 제외하되 total/history에는 남고, 원래 reason을 접힌 archived history에 표시. API 및 실제 page script 테스트 통과. |

## Findings

없음. 따라서 severity/file/line/repro를 갖는 미해결 finding은 0개입니다. 이전 F1 HIGH, F2 MEDIUM, F3 MEDIUM은 위 재현에서 모두 안전 거절로 바뀌었습니다.

## 안전·한계

운영 DB `/Volumes/Data/dev/gjc-fleet/.local/fleet.sqlite`를 열지 않았습니다. 구현자·첫 검토자 디렉터리는 읽기만 했습니다. 서비스 변경, commit, push를 하지 않았고 본 작업공간 안에 중첩 git 저장소를 만들지 않았습니다. SQLite는 OS temp fixture와 복사 DB만 사용했습니다. 실제 HOMEPC/Windows 원격 호출은 하지 않았으며 SSH 검증은 fixture 기반입니다. 이미 신뢰된 task snapshot transport 자체나 broker가 악의적인 경우까지 인증하는 설계는 아닙니다. node_retired는 그 자체가 원격 부재 증명이 아닌 명시적 운영자 예외입니다. archive는 모든 후속 메타데이터 쓰기를 금지하는 완전한 write freeze라는 판정도 하지 않습니다.
