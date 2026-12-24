import { realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function outputPath(path: string): string {
	const name = basename(path);
	// Reject Windows ADS, device names and aliases even when running on POSIX.
	if (/[<>:"/\\|?*\x00-\x1f]|[. ]$/u.test(name) || !name ||
		/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(name) ||
		/^(?:memory|skill|soul)\.md$/iu.test(name)) {
		throw new Error("unsafe output filename (MEMORY.md, SKILL.md and SOUL.md are read-only)");
	}
	return join(realpathSync(dirname(path)), name);
}

export function writeReport(path: string, text: string): void {
	// Exclusive creation prevents overwriting inputs, config, aliases or any existing report.
	writeFileSync(outputPath(path), text, { flag: "wx", mode: 0o600 });
}

export function display(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}
