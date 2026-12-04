/**
 * Coverage of the four stopped Hermes commerce watchers (task 608).
 *
 * Read against macmini ~/.hermes/scripts and ~/.hermes/cron/jobs.json,
 * oracle iso472/bot-3 scripts+skills, and Orca bot-3 automation backups.
 * A skill page that only names the legacy script is not a replacement.
 * Nothing here is scheduled.
 */
export type Verdict = "absorbed" | "partial" | "missing";

export type WatcherCoverage = {
	id: "rg_stow" | "naver_claim" | "ssg_duplicates" | "inquiry_archive";
	legacy: string;
	legacyPresent: boolean;
	does: string;
	replacement: string;
	verdict: Verdict;
	evidence: string[];
};

export const COVERAGE: readonly WatcherCoverage[] = [
	{
		id: "rg_stow",
		legacy: "rg_stow_move_watch.sh",
		legacyPresent: true,
		does: "로켓그로스 입고(STOWING)를 사방넷 002→003 재고이동으로 등록. 기본은 dry-run, --apply만 이동·상태기록.",
		replacement: "없음",
		verdict: "missing",
		evidence: [
			"macmini:~/.hermes/scripts/rg_stow_move_watch.sh",
			"macmini:~/.hermes/scripts/rg_stow_move_watch.py",
			"macmini:~/.hermes/cron/jobs.json#로켓그로스 적치→사방넷 이동 enabled=false",
			"oracle:iso472/bot-3/skills/inbound-purchase-costing-inventory/references/inventory-reconciliation-3pl-and-rg.md (names the legacy script only)",
		],
	},
	{
		id: "naver_claim",
		legacy: "naver_claim_watch.sh",
		legacyPresent: true,
		does: "네이버 3스토어 취소·교환·반품 변경을 공식 API로 읽어 차이만 보고. 환불·회수·교환출고는 하지 않음.",
		replacement: "없음",
		verdict: "missing",
		evidence: [
			"macmini:~/.hermes/scripts/naver_claim_watch.sh",
			"macmini:~/.hermes/scripts/naver_claim_watch.py",
			"macmini:~/.hermes/cron/jobs.json#네이버 원몰 교환·반품 3스토어 변경 감시 enabled=false",
			"oracle:iso472/bot-3/skills/sabangnet-cs-and-claims/references/naver-claims-and-talktalk-owner-cli.md (names the legacy script only)",
		],
	},
	{
		id: "ssg_duplicates",
		legacy: "ssg_duplicates_auto_run.sh",
		legacyPresent: true,
		does: "신세계 001 중복 문의만 004로 강제전환(--apply). 고객 답변 송신은 없음.",
		replacement: "없음",
		verdict: "missing",
		evidence: [
			"macmini:~/.hermes/scripts/ssg_duplicates_auto_run.sh",
			"macmini:~/.hermes/scripts/cs_force004_duplicates_auto.py",
			"macmini:~/.hermes/cron/jobs.json#SSG 확실한 중복만 004 자동정리 enabled=true (legacy still scheduled; no xenon/orca replacement)",
		],
	},
	{
		id: "inquiry_archive",
		legacy: "talktalk_public_archive_sync.sh",
		legacyPresent: true,
		does: "톡톡 공개 웹훅 수신분과 신세계 쪽지 아카이브를 로컬 DB로 증분 적재. 발송 API는 호출하지 않음.",
		replacement: "없음",
		verdict: "missing",
		evidence: [
			"macmini:~/.hermes/scripts/talktalk_public_archive_sync.sh",
			"macmini:~/.hermes/talktalk-public/archive-releases/84c82d1a20a0861c07baaaafa82b14ae087c04bf/talktalk_public_archive_sync.py",
			"macmini:~/.hermes/scripts/ssg_note_archive_sync.sh",
			"macmini:~/.hermes/cron/jobs.json#톡톡 공개 수신 DB enabled=false",
			"macmini:~/.hermes/cron/jobs.json#신세계 쪽지·대화 DB enabled=false",
		],
	},
];

export function gaps(): readonly WatcherCoverage[] {
	return COVERAGE.filter((row) => row.verdict !== "absorbed");
}
