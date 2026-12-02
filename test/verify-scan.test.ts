import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { scanSourceFiles } from "../scripts/verify";
import { sha256 } from "../src/workspace";

const roots: string[] = [];
afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function makeTree(): string {
	const root = mkdtempSync(join(tmpdir(), "verify-scan-test-"));
	roots.push(root);
	for (const dir of ["src", "test", "scripts"]) {
		for (const sub of ["b", "a"]) {
			const subDir = join(root, dir, sub);
			mkdirSync(subDir, { recursive: true });
			for (const name of ["z.ts", "a.ts", "m.ts"]) {
				writeFileSync(join(subDir, name), `${dir}/${sub}/${name}\n`);
			}
		}
	}
	return root;
}

async function sequentialBaseline(root: string, dirs: readonly string[]): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	async function scan(path: string) {
		for (const entry of (await readdir(path, { withFileTypes: true })).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const full = join(path, entry.name);
			if (entry.isDirectory()) await scan(full);
			else if (entry.isFile())
				files[relative(root, full)] = sha256(await Bun.file(full).bytes());
		}
	}
	for (const dir of dirs) await scan(join(root, dir));
	return files;
}

describe("verify scanSourceFiles", () => {
	test("matches sequential scan keys, order, and sha256 digests", async () => {
		const root = makeTree();
		const dirs = ["src", "test", "scripts"];
		const expected = await sequentialBaseline(root, dirs);
		const actual = await scanSourceFiles(root, dirs);
		expect(Object.keys(actual)).toEqual(Object.keys(expected));
		expect(actual).toEqual(expected);
	});

	test("hashes files concurrently within the configured limit", async () => {
		const root = makeTree();
		let inFlight = 0;
		let maxInFlight = 0;
		const limit = 6;
		const result = await scanSourceFiles(root, ["src", "test", "scripts"], {
			concurrency: limit,
			readBytes: async (path) => {
				inFlight++;
				if (inFlight > maxInFlight) maxInFlight = inFlight;
				await new Promise((r) => setTimeout(r, 5));
				const bytes = await Bun.file(path).bytes();
				inFlight--;
				return bytes;
			},
		});
		expect(Object.keys(result)).toHaveLength(18);
		expect(maxInFlight).toBeGreaterThan(1);
		expect(maxInFlight).toBeLessThanOrEqual(limit);
	});
});
