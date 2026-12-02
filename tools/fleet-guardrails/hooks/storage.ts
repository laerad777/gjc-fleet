import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
	return value as Record<string, unknown>;
}

export function text(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error("expected nonempty text without control characters");
	return value;
}

export function json(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

export function absent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function optionalBytes(path: string): Buffer {
	try { return readFileSync(path); } catch (error) {
		if (!absent(error)) throw error;
		return Buffer.alloc(0);
	}
}

// The parent must be operator-owned. No lock stealing: an interrupted owner is ambiguous.
export function locked<T>(path: string, action: () => T): T {
	mkdirSync(path, { mode: 0o700 });
	try { return action(); } finally { rmdirSync(path); }
}

export function atomicWrite(path: string, data: string | Buffer): void {
	const temp = join(dirname(resolve(path)), `.guardrail-${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	let published = false;
	try {
		try {
			writeFileSync(fd, data);
			fsyncSync(fd);
		} finally { closeSync(fd); }
		renameSync(temp, path);
		published = true;
	} finally { if (!published) unlinkSync(temp); }
}

export function appendLine(path: string, previous: Buffer, row: unknown): void {
	// Preserve even malformed historical bytes. Isolate an unterminated tail so it
	// never eats the next valid receipt. Rename publishes either complete generation.
	const separator = previous.length && previous.at(-1) !== 10 ? "\n" : "";
	atomicWrite(path, Buffer.concat([previous, Buffer.from(`${separator}${JSON.stringify(row)}\n`)]));
}

export function lines(bytes: Buffer): unknown[] {
	const rows: unknown[] = [];
	for (const line of bytes.toString("utf8").split("\n")) {
		if (!line) continue;
		try { rows.push(JSON.parse(line)); } catch { /* Keep damaged lines, but do not interpret them. */ }
	}
	return rows;
}
