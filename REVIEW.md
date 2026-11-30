# Independent review

VERDICT: NOT CLEAN

## 결론

보관 전환·이력 보존·화면 분리는 대체로 구현되어 있고, 기존 커밋과 비교해 새로 실패한 전체 테스트는 없습니다. 그러나 **실제 조회 없이 만든 세션 목록을 최신 증거로 인정해 예약을 해제할 수 있습니다.** 따라서 위조 증거에 대한 안전성까지 충족했다고 판정할 수 없습니다.

## 검토 대상과 동일성

- 독립 검토 작업공간: `db166d99-3d10-413a-8a15-983cb8c5e611-3e2fa247-cc41-49fa-adec-ea5f0aefa0d8`.
- 기준 커밋: `9c3a1ee4d0c1a3f9e3870667b62f01db89d52693`.
- 구현자 작업공간은 읽기만 했습니다. 패치를 검토자 작업공간으로 복사하고 적용했습니다.
- `archive-transition.patch` SHA256: `62ebb25f39efdb48003e461a858c2df1ade7650f1c2a7099f4eaca88d728d1ab`.
- 기준 커밋에서 `git apply --check archive-transition.patch`: exit **0**. 적용도 성공했습니다.
- 적용 후 양쪽 `git diff --binary`가 정확히 일치합니다. 변경된 tracked 파일 7개와 untracked `test/archive.test.ts`, `RESULT.md`의 바이트가 모두 같습니다. 파일별 SHA256은 `.local/review-manifest.json`에 있습니다.
- 패치 자신과 기존의 작업공간 식별 파일 `.fleet-identity.json`은 패치 내용 비교 대상이 아닙니다. 식별 파일은 수정하지 않았습니다. 다른 비추적 제품 변경은 없었습니다.
- 변경된 README, CLI, 계약 타입, Fleet, store, dashboard API/page와 새 행동 테스트의 각 변경을 검토했습니다.

## 발견 사항

### F1 — HIGH — 조회 출처와 실제 조회 시각을 검증하지 않아 위조·재날짜 증거로 보관 가능

- 위치: `src/store.ts:1244-1262`, 특히 `1254-1262`; 외부 파일 진입점 `src/cli.ts:250-254`.
- `capturedAt`, `nodeId`, `ok`, `source`, `scope`, `sessions` 모두 요청자가 작성합니다. 검증은 그 값의 모양과 요청자 지정 시간의 나이만 확인합니다. SHA256은 변경 여부 식별용이지 broker가 실제로 발급했다는 증명이 아닙니다.
- 재현: 임시 SQLite에 보유 중인 `blocked_unknown` 작업을 만들고, 실제 broker 조회 없이 `{capturedAt: now, nodeId: task.nodeId, sessionList:{ok:true,result:{version:2,source:'broker',scope:'all',selection:{scope:'all'},warnings:[],sessions:[]}}}`를 제출합니다. `archive()`가 `archived`를 반환하고 `held=false`가 됩니다. 오래된 목록에 현재 시각을 붙이는 것도 동일 경로입니다.
- 영향: 실제 세션이 살아 있어도 이를 숨긴 빈 목록으로 활성 문제 목록에서 제거하고 예약을 풀 수 있습니다. 목록에 살아 있는 세션을 정직하게 넣었을 때의 거절 검사는 통과하지만, 목록 자체의 진위를 보장하지는 않습니다.
- 실제 재현: `.local/review-probes.test.ts`의 `REPRO: invented empty broker evidence accepted without any capture/provenance`가 이 허용 동작을 확인합니다. 이 테스트의 통과는 결함 재현 성공이며 안전성 통과를 뜻하지 않습니다.
- 해결: 원래 노드에 대한 신뢰 가능한 실제 조회를 전환 경계에서 수행하거나, 신뢰 가능한 캡처 주체가 발급하고 서버가 검증하는 노드·시간·목록 결합 증거를 요구해야 합니다. 임의 JSON과 자기 선언 시간만으로 검증 완료를 주장하면 안 됩니다. 구현자 RESULT의 '호출자가 정직해야 함' 고지는 정직한 운영자 신뢰 모델의 한계를 설명하지만 위조 방어를 구현하지는 않습니다.

### F2 — MEDIUM — 노드 식별자의 런타임 검증이 없어 누락값끼리 비교하면 증거가 허용됨

- 위치: `src/store.ts:1244-1256`, `src/contracts.ts:71-75`.
- `ArchiveEvidence.nodeId`는 타입 선언만 있고 런타임의 비어 있지 않은 문자열 검사가 없습니다. 저장된 작업에 `nodeId`가 없고 증거에도 없으면 `undefined === undefined`가 참이 됩니다.
- 재현: 복사된 임시 DB의 unknown 작업에서 `nodeId`를 제거하고, 증거에서도 `nodeId`를 생략합니다. 나머지 목록 모양과 시각을 맞추면 보관이 허용됩니다. `.local/review-probes.test.ts`의 `REPRO: omitted node identity accepted when retained task has no node`에서 확인했습니다.
- 영향/범위: 정상 예약 경로의 작업에는 노드가 있어 이 전제는 일반 정상 경로가 아니라 기존 불완전·손상 행입니다. 그러나 기존 행을 JSON 그대로 읽는 저장소에서 이러한 행과 형식 불량 증거를 함께 거절하지 못합니다. 원래 노드에 대한 증거라는 주장을 할 수 없습니다.
- 해결: 작업의 원래 노드와 증거 노드를 각각 필수 비어 있지 않은 문자열로 검증하고, 원래 노드를 확정할 수 없는 작업은 보관을 거절해야 합니다.

### F3 — MEDIUM — 기존 writer가 같은 스키마를 열어 archived 상태를 되돌릴 수 있음

- 위치: `src/store.ts:239-242,280-285`; 새 phase 저장 위치 `src/store.ts:1280`.
- 스키마 버전이 계속 1이므로 기존 `9c3a1ee`의 FleetStore도 archived 행이 생긴 DB를 쓰기 모드로 엽니다. 기존 writer는 archived 종료 경계를 모릅니다.
- 실제 재현: 수정본으로 unknown 작업을 보관한 임시 DB 복사본을 기준 커밋의 BaseStore로 다시 열고 `markUnknown(id, 'late old writer')`를 호출하면 phase가 `blocked_unknown`으로 돌아갑니다. archivedFrom은 남아 있어 서로 모순된 행이 됩니다. 독립 프로브에서 확인했습니다.
- 범위: 수정본 단독 writer에서는 이 경로가 없습니다. 기존 프로세스와 혼용하거나 구버전으로 되돌리는 상황에 한정한 배포/마이그레이션 안전 문제입니다. 실제 운영에 구버전 writer가 남아 있다는 주장은 아닙니다.
- 해결: 새 상태가 도입된 DB에 구버전 writer가 접근하지 못하도록 영속 writer/schema 경계를 두거나, 모든 writer 교체를 보장하는 명시적인 배포 경계를 마련하고 검증해야 합니다.

## 요구사항별 확인

| 항목 | 관찰 |
|---|---|
| 허용/거절 phase | 세 unknown/failed 상태만 허용. queued/preparing/dispatching/active/approval_required/succeeded/completed_unverified/cancelled 거절 행동 테스트 존재·통과 |
| 살아 있는 세션 | sessionId, taskId/attemptId 필드, cwd와 문자열 locator 내 작업/시도 식별자 검사 확인. supplied live 매칭 거절 테스트 통과 |
| 삭제 금지 | archive 구현에 DELETE 없음. tasks/operations/audit 기존 행 보존 및 result 유지 행동 테스트 통과. receipts 삭제 경로도 없음 |
| archivedFrom | 원래 phase/reason/result 저장. 후속 verifyResult로 현재 result가 바뀌어도 archivedFrom.result와 archived phase가 유지됨을 별도 SQLite 테스트로 확인 |
| 감사/해제 | 시간·actor·증거 digest를 archived 이벤트에 기록. held일 때만 released 기록, 동일 재요청에서 중복 없음. 하나의 트랜잭션에서 처리 |
| 멱등성 | 같은 증거/actor 재요청 허용, 다른 증거/actor 충돌 거절. 동일 재요청은 시각이 지난 뒤에도 반환하는 설계이며 새 전환은 아님 |
| 증거 누락/빈 객체 | undefined/null/{}/불완전 sessionList 거절 및 held 유지 별도 확인. 완전한 모양의 빈 sessions 목록은 허용하므로 F1의 신뢰 문제가 남음 |
| 오래됨/미래/불완전 | 5분 초과·미래·다른 노드·warnings·scope·누락 live·페이지/partial 거절 테스트 통과. 자기 선언 capturedAt 재작성 방어는 없음 |
| phase와 DB 스키마 | Phase 타입에 archived 추가, 외부 Observation에서는 제외하며 기존 core 관측 검증 whitelist는 그대로여서 외부 archived 관측을 허용하지 않음. DB schema/user_version은 기존 1 유지 |
| 기존 DB 로드 | 기준 커밋의 실제 FleetStore로 임시 SQLite를 생성하고 행을 채워 닫은 뒤 파일을 COPY. 수정본으로 복사본을 열고 archived 전환·기존 이벤트 유지·읽기 전용 재열기 성공. 운영 DB는 사용하지 않음 |
| 기존 런타임 phase 검증 | task()/tasks()는 JSON.parse만 수행. 임의 phase도 로드되는 것은 기준 코드에도 있던 한계이며 새 회귀로 세지 않음. 새 archivedFrom 구조도 별도 런타임 스키마 검증은 없음 |
| 대시보드/API | tasks/archivedTasks 분리, trouble/outcome/pipeline에서 제외, 전체 이력 총수 유지. 실제 페이지 script 실행 테스트에서 기본 접힌 보관 이력과 원래 reason 표시 확인 |
| 후속 작업 | 관측/unknown/cancel 완료는 archived를 다시 활성 phase로 바꾸지 않음. 기존 저장/검증 메서드 일부는 부가 정보를 더할 수 있지만 이것만으로 원래 스냅샷 변경이나 새 실행의 증거라고 판단하지 않음 |

## 실제 실행한 검증

Bun `1.4.4 (38afee6c8)`.

| 대상/명령 | exit | 결과 |
|---|---:|---|
| 수정본 `bun test test` | **1** | **290 pass, 11 skip, 10 fail**, 311 tests / 21 files, 2725 expect calls |
| 수정본 `bun run build` | **0** | index/CLI/node 빌드 성공 |
| 기준 커밋 복사본 `.local/review-base`: `bun test test` | **1** | **262 pass, 11 skip, 10 fail**, 283 tests / 20 files, 2591 expect calls |
| 기준 커밋 복사본 `bun run build` | **0** | 빌드 성공 |
| 독립 프로브 `bun test ./.local/review-probes.test.ts` 최종 실행 | **0** | **8 pass, 0 fail**, 20 expect calls |
| `git diff --check` | **0** | 공백 오류 없음 |

전체 테스트의 실패 이름과 오류를 양쪽에서 비교했습니다. **같은 10개 기존 실패가 그대로입니다**: operator의 9개 UI 시나리오는 기존 `approvalContract` 입력의 `Unexpected field`와 관련되고, sdk-ui의 1개 cleanup 오류 보존 테스트는 `AggregateError` 대신 기존 `Original UI registration ACK mismatch`를 받습니다. 새 28개 테스트는 통과했지만, 이것이 위조 증거 검증 완료를 뜻하지는 않습니다. 전체 테스트 성공을 주장하지 않습니다. 원본 실행 출력 참조: `artifact://3`(수정본), `artifact://4`(기준).

프로브 최초 실행 `bun test .local/review-probes.test.ts`는 Bun이 숨김 디렉터리를 필터로 취급해 테스트를 찾지 못하여 exit 1이었습니다. 명시적 `./` 경로로 수정해 실행했고, 최종 결과는 위 표와 같습니다. 테스트를 숨기거나 제품 소스를 바꾸지 않았습니다.

### 추가 조사: 보관 후 부가 변경과 효과 요청

별도 읽기 전용 검토와 실제 프로브에서, terminal failed 작업을 보관한 뒤에도 `claimOperation('stop')` 및 `claimOperation('verify-test')`가 새 intent를 허용하는 것을 확인했습니다(`src/store.ts:856-865`). 실제 세션 종료나 테스트 명령은 실행하지 않았습니다. 해당 intent는 Fleet의 stop/result 경로에서 외부 동작에 쓰입니다. 다만 요청의 '보관 전환 자체가 세션을 종료하지 않음'과 '원래 결과를 archivedFrom에 보존'은 모든 후속 관리 동작을 금지한다는 뜻과 동일하지 않으므로, 이것만으로 별도 확정 결함을 추가하지 않았습니다. 보관을 완전한 쓰기 금지 경계로 사용할 경우에는 이 예외를 막아야 합니다. verifyResult 후 원래 archivedFrom.result는 변하지 않았습니다.

## 안전 경계

운영 `.local/fleet.sqlite`를 읽거나 수정하지 않았습니다. 운영 서비스 실행/설정 변경, 구현자 작업공간 수정, commit/push는 하지 않았습니다. 전체 테스트와 빌드는 검토자 복사본 및 그 안의 기준 커밋 복사본에서 실행했습니다. DB 검증은 임시 SQLite와 그 복사본만 사용했습니다.
