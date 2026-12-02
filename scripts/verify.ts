import { mkdir, readdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { digest } from "../src/core";
import { run, sha256 } from "../src/workspace";
import { hashTopLevelFiles } from "./verify-hash-files";
import {
	buildFailedVerificationManifest,
	probeVerificationGit,
	verificationStopSummary,
} from "./verification-git-prerequisite";

const SOURCE_SCAN_CONCURRENCY = 32;

async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	async function worker() {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]!);
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker),
	);
	return results;
}

async function collectSortedFiles(dirPath: string): Promise<string[]> {
	const entries = (await readdir(dirPath, { withFileTypes: true })).sort(
		(a, b) => a.name.localeCompare(b.name),
	);
	const nested = await Promise.all(
		entries.map(async (entry): Promise<string[]> => {
			const full = join(dirPath, entry.name);
			if (entry.isDirectory()) return collectSortedFiles(full);
			if (entry.isFile()) return [full];
			return [];
		}),
	);
	return nested.flat();
}

/**
 * Traverse `dirs` under `root` and hash every regular file with bounded concurrency,
 * preserving the deterministic depth-first sorted key order of sequential scanning.
 */
export async function scanSourceFiles(
	root: string,
	dirs: readonly string[] = ["src", "test", "scripts"],
	options: {
		concurrency?: number;
		readBytes?: (path: string) => Promise<Uint8Array>;
	} = {},
): Promise<Record<string, string>> {
	const concurrency = options.concurrency ?? SOURCE_SCAN_CONCURRENCY;
	const readBytes =
		options.readBytes ?? ((path: string) => Bun.file(path).bytes());
	const allPaths = (
		await Promise.all(dirs.map((dir) => collectSortedFiles(join(root, dir))))
	).flat();
	const hashes = await mapLimit(allPaths, concurrency, async (full) =>
		sha256(await readBytes(full)),
	);
	const files: Record<string, string> = {};
	for (let i = 0; i < allPaths.length; i++) {
		files[relative(root, allPaths[i]!)] = hashes[i]!;
	}
	return files;
}

async function main() {
	const root = process.cwd();
	// Host shells sometimes export GJC_SDK_BROKER_AUTOSTART=0 for list/archive probes.
	// That inheritance breaks real `gjc sdk session.create` under bun test (throwaway
	// --agent-dir brokers must autostart). Clear it for the whole verify process;
	// individual list/archive spawns still force "0" on their own env.
	delete process.env.GJC_SDK_BROKER_AUTOSTART;
	const directory = join(
		root,
		".local",
		"evidence",
		"verification",
		randomUUID(),
	);
	await mkdir(directory, { recursive: true, mode: 0o700 });

	/** Announce the packaging Git floor before any suite command. Reuses assessGitVersion via probeVerificationGit; does not lower MIN_GIT or skip tests. Probe failures (missing, timeout, overflow, nonzero exit) are classified before version text and always leave the same failed manifest. */
	const prerequisite = await probeVerificationGit({ cwd: root });
	await writeFile(
		join(directory, "00.git-version.json"),
		JSON.stringify(prerequisite, null, 2) + "\n",
		{ mode: 0o600 },
	);
	console.log(JSON.stringify(prerequisite));
	if (prerequisite.status !== "ok") {
		const manifest = buildFailedVerificationManifest(prerequisite);
		const text = JSON.stringify(manifest, null, 2);
		await writeFile(join(directory, "manifest.json"), text, { mode: 0o600 });
		console.log(
			JSON.stringify(
				verificationStopSummary(
					relative(root, join(directory, "manifest.json")),
					text,
					manifest,
				),
			),
		);
		process.exitCode = 1;
		process.exit(1);
	}

	const commands = [
		["bunx", "tsc", "--noEmit"],
		["bunx", "tsc", "--noEmit", "-p", "tsconfig.test.json"],
		["bun", "test", "test"],
		["bun", "run", "build"],
		["bun", "src/cli.ts", "--help"],
		["bun", "scripts/license-check.ts"],
	];
	const records: any[] = [];
	for (const [index, argv] of commands.entries()) {
		const startedAt = new Date().toISOString();
		const result = await run(argv, root, 8 * 1024 * 1024);
		const prefix = String(index + 1).padStart(2, "0");
		await writeFile(join(directory, prefix + ".stdout"), result.stdout, {
			mode: 0o600,
		});
		await writeFile(join(directory, prefix + ".stderr"), result.stderr, {
			mode: 0o600,
		});
		records.push({
			argv,
			exit: result.exit,
			startedAt,
			endedAt: new Date().toISOString(),
			stdoutPath: prefix + ".stdout",
			stderrPath: prefix + ".stderr",
			stdoutDigest: sha256(result.stdout),
			stderrDigest: sha256(result.stderr),
		});
		console.log(
			JSON.stringify({
				argv,
				exit: result.exit,
				stdoutDigest: sha256(result.stdout),
				stderrDigest: sha256(result.stderr),
			}),
		);
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
	}
	const files = await scanSourceFiles(root);
	const topLevel = await hashTopLevelFiles(root);
	Object.assign(files, topLevel.files);
	const manifest = {
		schemaVersion: 1,
		kind: "local-independent-module-verification",
		runtime: { bun: Bun.version, platform: process.platform, arch: process.arch },
		prerequisite,
		commands: records,
		sourceFiles: files,
		skippedSourceFiles: topLevel.skipped,
		sourceDigest: digest(files),
		liveExecutionClaim: false,
		passed: records.every((r) => r.exit === 0),
	};
	const text = JSON.stringify(manifest, null, 2);
	await writeFile(join(directory, "manifest.json"), text, { mode: 0o600 });
	console.log(
		JSON.stringify({
			manifest: relative(root, join(directory, "manifest.json")),
			sha256: sha256(text),
			sourceDigest: manifest.sourceDigest,
			passed: manifest.passed,
		}),
	);
	process.exitCode = manifest.passed ? 0 : 1;
}

if (import.meta.main) {
	await main();
}
