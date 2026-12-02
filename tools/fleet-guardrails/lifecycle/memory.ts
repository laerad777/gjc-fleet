import { readFileSync } from "node:fs";

export type Limits = { lines: number; bytes: number };
export const DEFAULT_LIMITS: Readonly<Limits> = { lines: 200, bytes: 25 * 1024 };
export type GateStatus = "PASS" | "WARN" | "FAIL";

export function physicalLines(text: string): string[] {
	if (!text) return [];
	const lines = text.split(/\r\n|[\n\r]/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function measure(used: number, limit: number) {
	if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("limits must be positive safe integers");
	const percent = (used / limit) * 100;
	const status: GateStatus = used >= limit ? "FAIL" : used >= limit * 0.8 ? "WARN" : "PASS";
	return { used, limit, percent, status };
}

export function memoryUsage(bytes: Uint8Array, limits: Readonly<Limits> = DEFAULT_LIMITS) {
	const lines = measure(physicalLines(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")).length, limits.lines);
	const size = measure(bytes.byteLength, limits.bytes);
	const status = lines.status === "FAIL" || size.status === "FAIL" ? "FAIL"
		: lines.status === "WARN" || size.status === "WARN" ? "WARN" : "PASS";
	const exitCode = { PASS: 0, WARN: 1, FAIL: 2 }[status];
	return { lines, bytes: size, status, exitCode };
}

export function checkMemory(path: string, limits?: Limits) {
	return memoryUsage(readFileSync(path), limits);
}

export const UNTRUSTED_OPEN = "<UNTRUSTED_CONTENT>\n";
export const UNTRUSTED_CLOSE = "\n</UNTRUSTED_CONTENT>";

function encodeUntrusted(text: string): string {
	return JSON.stringify(text).replace(/[<>&\u2028\u2029]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function wrapUntrustedContent(text: string): string {
	if (text.startsWith(UNTRUSTED_OPEN) && text.endsWith(UNTRUSTED_CLOSE)) {
		const payload = text.slice(UNTRUSTED_OPEN.length, -UNTRUSTED_CLOSE.length);
		try {
			const decoded: unknown = JSON.parse(payload);
			if (typeof decoded === "string" && encodeUntrusted(decoded) === payload) return text;
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	return `${UNTRUSTED_OPEN}${encodeUntrusted(text)}${UNTRUSTED_CLOSE}`;
}
