# Archive transition real fix

## 결과

검증된 corrected candidate 위에 archive 전환을 이식하고 독립 검토 F1/F2/F3을 수정했습니다. 최종 전체 테스트와 빌드는 모두 exit 0입니다. 독립 재검토 판정은 아직 받지 않았습니다.

## 기준 및 무결성

- 입력 패키지: `/tmp/homepc-correction-package.tar.gz`
- SHA256 확인: `96a4a34eab1c7d2b621d5ccd580233f4185000d13bb9241009bc1a5ebf6eee91`
- 모든 tar member의 절대 경로/상위 경로/심볼릭 링크/하드 링크/특수 파일을 거절하도록 검사한 뒤, OWN workspace의 `corrected-candidate/`에 해당 prefix만 추출했습니다. 초기 Python extractall filter 옵션은 호스트 Python 미지원으로 실패했고, 경로와 member 타입 검증 후 재실행했습니다.
- 원본 archive 패치 SHA256 확인: `62ebb25f39efdb48003e461a858c2df1ade7650f1c2a7099f4eaca88d728d1ab`
- `corrected-baseline/`: 수정 전 corrected candidate의 복사본. 9c3a1ee를 통합 기준으로 사용하지 않았습니다.
- `vulnerable-port/`: archive 패치 이식 후 보안 수정 전 스냅샷. 검토 결함의 red 재현에 사용했습니다.
- corrected candidate의 verification-parent linkage 및 관련 dashboard 필드/집계/CLI/Fleet 동작을 유지했습니다. 기존 verification-relationship 테스트도 최종 전체 테스트에 포함됩니다.

## 수정

1. **신뢰 가능한 보관 시점 조회**: `Fleet.archive`가 작업에 기록된 `nodeSnapshot.sdkTransport`로 `sdk session list --scope all --json`을 실행합니다. 변경 가능한 registry transport를 대신 사용하지 않습니다. 로컬/SSH POSIX/SSH Windows에서 `GJC_SDK_BROKER_AUTOSTART=0`을 설정합니다. 15초 제한, stdout 8MiB/stderr 1MiB 제한을 둡니다.
2. **위조 증거 차단**: 모듈 비공개 WeakMap에서 Fleet이 발급한 일회용 토큰만 store 전환을 허용합니다. 토큰은 정확한 store와 task snapshot digest에 결합됩니다. 공개 `store.archive`에 현재 시각과 빈 세션 목록을 제출해도 권한을 얻지 못합니다. 호출자가 제공하는 파일은 `--notes FILE`로 감사용 주석만 첨부합니다.
3. **관측 결합 및 거절**: Fleet 시각, 원래 nodeId, 실제 실행 command, raw stdout SHA256을 감사 이벤트에 기록합니다. 관측 나이 0~5분, 완전한 성공 all-scope broker 응답, 명시적 liveness/locator를 요구합니다. 조회 실패/시각 이상/불완전 응답/살아 있는 원래 sessionId/작업·attempt 식별자 또는 cwd-locator 일치는 거절하며 예약을 유지합니다.
4. **명시적 예외**: nodeId는 비어 있지 않아야 하며 기록된 snapshot id와 같아야 합니다. registry에서 사라진 노드는 `--operator-override node_retired --reason TEXT`가 필요합니다. 이는 현재 원격 liveness를 확인했다는 주장이 아니라 별도의 감사 가능한 운영자 예외입니다. session과 create receipt가 모두 없으면 `never_started` 또는 `create_outcome_unknown_operator_confirmed` 분류와 이유가 필요합니다. node_retired와 이 조건이 함께 있으면 추가 `--no-session-confirmation KIND --no-session-reason TEXT`가 필요해 retirement로 분류를 우회하지 못합니다.
5. **스키마 fence**: DB user_version 및 fleet_meta를 v2로 이전합니다. v1 writer의 새 연결은 거절됩니다. SQLite trigger는 이미 열린 writer가 archived phase를 다른 phase로 되돌리지 못하게 합니다. 읽기 전용은 정상 v1/v2를 변경 없이 읽고 PRAGMA/metadata 불일치는 거절합니다. 복사한 old-shape DB의 이전과 이력 보존, 원본 v1 보존, 이미 열린 쓰기 연결 방어를 테스트했습니다.
6. 원래 archive 이력·결과 snapshot·예약 해제·dashboard 활성/보관 분리·기본 접힌 보관 이력·멱등 동작을 유지했습니다. 외부 관측 phase로 archived를 허용하지 않습니다.

### CLI 예

- 일반 보관: `task archive ID [--notes FILE]`
- 시작하지 않은 작업 분류: `task archive ID --operator-override never_started --reason TEXT`
- create 결과 미상 운영자 확인: `task archive ID --operator-override create_outcome_unknown_operator_confirmed --reason TEXT`
- 사라진 노드: `task archive ID --operator-override node_retired --reason TEXT`
- 사라진 노드이며 session/create outcome도 없음: 위 명령에 `--no-session-confirmation never_started --no-session-reason TEXT` 또는 해당 unknown 분류를 추가합니다.

위 명령을 운영 DB에 실행하지 않았습니다. 일반 API는 비동기 `Fleet.archive(id, request, actor)`입니다. 사용자 입력 evidence 객체는 더 이상 store 보관 권한이 아닙니다.

## 검증: 정확한 exit와 집계

모든 Bun 명령은 `/Users/jerome/.bun/bin/bun`을 사용했습니다. stdout/stderr는 `evidence/`에 원본 그대로 저장했습니다.

| 대상 | 명령 | exit | 결과 |
|---|---|---:|---|
| corrected baseline | `bun test test` | 0 | 381 pass, 11 skip, 0 fail; 392 tests / 32 files; 3668 assertions |
| corrected baseline | `bun run build` | 0 | 성공 |
| vulnerable port 독립 거절 프로브 | `bun test test/reviewer-rejection-probes.test.ts` | 1 | 0 pass, 3 fail; 위조 허용·node 누락 허용·old writer 허용을 실제 재현 |
| 최종 동일 독립 거절 프로브 | 같은 명령 | 0 | 3 pass, 0 fail; 7 assertions |
| 최종 집중 archive 테스트 | `bun test test/archive.test.ts test/archive-security.test.ts` | 0 | 43 pass, 0 fail; 166 assertions |
| 최종 전체 | `bun test test` | 0 | 424 pass, 11 skip, 0 fail; 435 tests / 34 files; 3844 assertions |
| 최종 빌드 | `bun run build` | 0 | index/CLI/node 빌드 성공 |

기준 대비 최종: **43개 테스트 추가, 실패 0→0, 건너뜀 11→11**. 9c3a1ee에서 보고된 과거 10개 실패를 현재 기준의 기존 실패로 분류하지 않았습니다.

중간 검증도 보존했습니다: 최초 focused 38 pass(exit 0), 강화 후 focused 43 pass(exit 0). 첫 전체 실행은 415 pass/11 skip/9 fail(exit 1), build exit 0이었습니다. 9개는 schema v2에 맞지 않는 기존 DB fixture/assertion/fault SQL 3개 및 새 required archivedTasks가 없는 화면 fixture로 인한 6개였습니다. 실제 native CHECK 오류 identity·connection close 검증을 유지한 채 v2 SQL로 변경했고, unsupported version을 3으로 바꾸고 v1/v2 metadata 불일치 검사를 추가했습니다. 화면에는 fallback을 넣지 않고 fixture에 `archivedTasks: []`를 추가했습니다. 최종 실행에서 모두 통과했습니다.

독립 프로브는 원본 검토의 공격 조건을 안전 거절 기대값으로 바꾼 동일 파일을 vulnerable/fixed에 복사해 실행했습니다. 이 보조 프로브는 실제 corrected-baseline old writer를 import하므로 배포 테스트에 포함하지 않고 `evidence/reviewer-rejection-probes.test.ts`에 보존했습니다. 배포되는 `test/archive-security.test.ts`에는 self-contained old-shape DB 복사/이전/trigger 테스트가 포함됩니다.

## 산출물

- `archive-transition-fixed.patch`
- SHA256: `4c07f9b420560d4ad0376f9db4f16003d1180096a87651859500ba0086d27292`
- 수정 11개 + 신규 테스트 2개 = 13개 파일. 신규 비추적 테스트도 패치에 포함했습니다.
- `evidence/patch-proof.json`: 파일별 이전/이후 SHA256, clean apply 결과, 재구성 바이트 일치 증거.
- `git apply --check`: exit 0; `git apply`: exit 0. 독립 scratch git index/repository만 만들었으며 commit은 하지 않았습니다. 패치 적용 후 모든 candidate 파일의 해시가 일치합니다.
- `git diff --no-index --check`: exit 1, stdout/stderr 모두 비어 있음(no-index의 차이 존재 exit; 공백 오류 출력 없음).
- `evidence/*.{stdout,stderr}`와 `*-receipts.json`: 기준, red/green, 중간 실패, 최종 명령의 원본 로그/exit.
- `corrected-candidate/`: 실제 최종 소스.

## 안전 및 한계

운영 DB `/Volumes/Data/dev/gjc-fleet/.local/fleet.sqlite`를 열지 않았습니다. DB 검증은 임시 DB와 그 복사본만 사용했습니다. 다른 implementer/reviewer 작업공간은 읽기만 했습니다. 서비스 변경, commit, push, PR 작업은 하지 않았고 기존 `.fleet-identity.json`은 그대로 두었습니다. 실제 HOMEPC/Windows 호스트에 원격 조회를 실행하지 않았습니다. SSH 경로 테스트는 command/env를 검증하고 로컬 fixture로 실행하는 방식입니다. node_retired는 명시적 운영자 예외이지 원격 세션 부재 증명이 아닙니다. 독립 재검토가 남아 있습니다.
