import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dir, "..");
export const WINDOWS_SHARD_COUNT = 10;
// Balance whole files by observed Windows Bun 1.4.4 file-group wall time
// from run 46161732814, longest first into the least-loaded group.
// New test files are assigned by a stable hash of their portable relative path.
export const WINDOWS_SHARD_MANIFEST = `
// Shard 1
autocustody.test.ts
dashboard.test.ts
dispose-differential.test.ts
export-public.test.ts
node-health-daemon-merge.test.ts
node-health-differential.test.ts
placement-preflight.test.ts
receiptless-diagnostic.test.ts
result-store-refusal-lease.test.ts
result-store-report-text.test.ts
result-store-watch.test.ts
source-transfer-budget.test.ts
verify-hash-files.test.ts

// Shard 2
candidate-package-hang.test.ts
collection-fuzz.test.ts
collection-performance.test.ts
dashboard-sampling-exit.test.ts
dispose.test.ts
export-record-review.test.ts
failure-diagnostic.test.ts
git-version-requirement.test.ts
local-backlog.test.ts
node-health-low-fixes.test.ts
node-health-review5.test.ts
operator-commands.test.ts
resource-return.test.ts
windows-reader.test.ts

// Shard 3
collection-result-store.test.ts
dashboard-completion-labels.test.ts
dashboard-contrast.test.ts
execution.test.ts
export-incomplete-main.test.ts
node-health-integration.test.ts
operator-exit-codes.test.ts
ordinary.test.ts
preflight-claim-fixes.test.ts
preparation-paths.test.ts
resource-return-r4.test.ts
result-store-backup-retry.test.ts
rpc-timeout.test.ts
source-transfer.test.ts

// Shard 4
backup.test.ts
collection-review-r2.test.ts
collection-review-r6.test.ts
coordinator-fixture.test.ts
dashboard-flat-look.test.ts
node-health-diagnostics.test.ts
node-health-gate.test.ts
onboarding.test.ts
refusal-review.test.ts
rollback.test.ts
selected-custody-cache.test.ts
spawn.test.ts
stack-operator-interactions.test.ts
workspace-shapes.test.ts

// Shard 5
archive-security.test.ts
cli-poll-public.test.ts
daemon.test.ts
node-health-dashboard.test.ts
node-health-port.test.ts
node-health-switch.test.ts
observation-deadline.test.ts
openat-create.test.ts
operation-receipts.test.ts
privacy-scan.test.ts
progress.test.ts
recovery-regressions.test.ts
rpc.test.ts
source-transfer-key-allocation.test.ts
stack-interactions.test.ts

// Shard 6
bounded-text.test.ts
candidate-package.test.ts
cell-survival.test.ts
clawhip-control.test.ts
collection-hazards.test.ts
dashboard-map-view.test.ts
dashboard-poll-view.test.ts
dashboard-pushkey.test.ts
node-refusals.test.ts
operator.test.ts
queue-unplaceable.test.ts
receiptless-settlement.test.ts
resource-return-diagnostic.test.ts
review-dispatch.test.ts

// Shard 7
archive-session-shapes.test.ts
autocustody-scheduler.test.ts
collection-review-r5.test.ts
dashboard-queue-layout.test.ts
discovery.test.ts
node-answer.test.ts
node-health-placement.test.ts
node-health-secret.test.ts
resource-return-fenced.test.ts
result-export.test.ts
result-store-resource-return.test.ts
result-upgrade.test.ts
sdk-ui.test.ts
settlement-consistency.test.ts
workspace.test.ts

// Shard 8
archive.test.ts
catch-site-behaviour.test.ts
cli-error.test.ts
collection-rv10.test.ts
dashboard-selection-reason.test.ts
diagnostic-deny.test.ts
export-public-error.test.ts
held-return.test.ts
integration-wiring.test.ts
license.test.ts
result-store-diagnostic.test.ts
result-store.test.ts
reviewer-adversarial.test.ts
storage-faults.test.ts
subject-link.test.ts

// Shard 9
cancel-interleave.test.ts
core.test.ts
daemon-note.test.ts
dashboard-clear-focus.test.ts
dashboard-status.test.ts
export-review-rollback.test.ts
inputs.test.ts
node-health-findings.test.ts
node-health-switch-off-ui.test.ts
node-health.test.ts
read-only.test.ts
release-probe-readonly.test.ts
results-atomic-deadline.test.ts
windows-native.test.ts
work-unit-differential.test.ts
work-unit.test.ts

// Shard 10
cli-differential.test.ts
collection-identity.test.ts
git-program.test.ts
node-health-property.test.ts
node-unregister.test.ts
observability.test.ts
onboarding-public-error.test.ts
planted-program.test.ts
receiptless-late-receipt.test.ts
refusal-low-fixes.test.ts
refusal-release.test.ts
rpc-path.test.ts
selected-custody.test.ts
windows-writer.test.ts
`;

export function parseShardManifest(manifest: string): string[][] {
	return manifest
		.replace(/\r\n/g, "\n")
		.trim()
		.split(/\n{2,}/)
		.map((group) =>
			group
				.split("\n")
				.map((name) => name.trim())
				.filter((name) => name && !name.startsWith("//"))
				.map((name) => (name.startsWith("test/") ? name : `test/${name}`)),
		);
}

export interface WindowsShardAssignment {
	shards: string[][];
	stale: string[];
	newcomers: { file: string; shard: number }[];
}

export function assignWindowsShards(
	discoveredTests: readonly string[],
	manifest: string = WINDOWS_SHARD_MANIFEST,
	shardCount: number = WINDOWS_SHARD_COUNT,
): WindowsShardAssignment {
	const baseShards = parseShardManifest(manifest);
	const expected = [...discoveredTests].sort();
	const expectedFiles = new Set(expected);
	const historic = baseShards.flat();
	const historicalSet = new Set(historic);
	const duplicates = [...new Set(historic.filter((file, idx) => historic.indexOf(file) !== idx))];
	if (baseShards.length !== shardCount || duplicates.length)
		throw new Error(`Invalid Windows shard manifest: ${JSON.stringify({ duplicates })}`);

	const stale = historic.filter((file) => !expectedFiles.has(file));
	const current = baseShards.map((shard) => shard.filter((file) => expectedFiles.has(file)));
	const newcomers = expected
		.filter((file) => !historicalSet.has(file))
		.map((file) => {
			const index = createHash("sha256").update(file).digest().readUInt32BE(0) % current.length;
			current[index]!.push(file);
			return { file, shard: index + 1 };
		});
	current.forEach((shard) => shard.sort());
	const listed = current.flat();
	const assigned = new Set(listed);
	if (
		assigned.size !== listed.length ||
		assigned.size !== expectedFiles.size ||
		expected.some((file) => !assigned.has(file))
	)
		throw new Error("Windows shard assignment does not cover each discovered test exactly once");

	return { shards: current, stale, newcomers };
}

export function parseShardArgs(
	argv: readonly string[],
	shardCount: number = WINDOWS_SHARD_COUNT,
): { shardNumber: number; listOnly: boolean } {
	const [arg, mode, ...extra] = argv;
	if (
		!arg ||
		!/^[1-9]\d*$/.test(arg) ||
		Number(arg) > shardCount ||
		(mode !== undefined && mode !== "--list") ||
		extra.length
	)
		throw new Error(`Usage: bun run scripts/windows-test-shards.ts SHARD (1–${shardCount}) [--list]`);
	return { shardNumber: Number(arg), listOnly: mode === "--list" };
}

export function discoverTestFiles(repoRoot: string = root): string[] {
	return readdirSync(resolve(repoRoot, "test"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/.test(entry.name))
		.map((entry) => relative(repoRoot, resolve(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort();
}

if (import.meta.main) {
	const { shards, stale, newcomers } = assignWindowsShards(discoverTestFiles(root));
	const { shardNumber, listOnly } = parseShardArgs(process.argv.slice(2));
	if (stale.length) console.error(`Windows shard retired paths: ${JSON.stringify(stale)}`);
	if (newcomers.length) console.error(`Windows shard new assignments: ${JSON.stringify(newcomers)}`);
	const shard = shards[shardNumber - 1]!;
	// Never invoke Bun with no paths: an empty argument list would run the full suite.
	if (!shard.length) throw new Error(`Windows shard ${shardNumber} is empty`);
	if (listOnly) {
		console.log(shard.join("\n"));
	} else {
		// Windows runners are much slower, so only there raise the per-test default
		// timeout from Bun's 5000ms to 15000ms. Explicit per-test timeouts still win.
		const timeoutArgs = process.platform === "win32" ? ["--timeout", "15000"] : [];
		const tests = Bun.spawnSync([process.execPath, "test", ...timeoutArgs, ...shard.map((path) => `./${path}`)], {
			cwd: root,
			// The daemon performance test runs only in the standalone, gate-required
			// "Windows focus (Daemon performance)" job; parallel shards distort its timing.
			env: { ...process.env, FLEET_WINDOWS_SHARD: "1" },
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		process.exit(tests.exitCode ?? 1);
	}
}
