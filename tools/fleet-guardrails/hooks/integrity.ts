import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { atomicWrite, json, locked, object } from "./storage.ts";

export function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function manifest(path: string): Record<string, string> {
	const entries = Object.entries(object(json(path)));
	for (const [name, hash] of entries) {
		if (!safeName(name) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
			throw new Error("invalid hook manifest entry");
		}
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

function safeName(name: string): boolean {
	return name.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) && !part.endsWith(".") &&
		!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

function digest(root: string, name: string): string {
	if (!safeName(name)) throw new Error("invalid hook path");
	const file = join(root, ...name.split("/"));
	try {
		if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error();
		return sha256(readFileSync(file));
	} catch { throw new Error(`missing or non-regular hook: ${name}`); }
}

export function verifyManifest(path: string, required: string[]): void {
	if (!required.length) throw new Error("name at least one active hook to verify");
	const hashes = manifest(path);
	const root = realpathSync(dirname(resolve(path)));
	for (const name of required) if (!Object.hasOwn(hashes, name)) throw new Error("active hook is not allowlisted");
	for (const [name, expected] of Object.entries(hashes)) {
		if (digest(root, name) !== expected) throw new Error(`hook sha256 mismatch: ${name}`);
	}
}

export function regenerateManifest(path: string, names: string[]): string[] {
	if (!names.length) throw new Error("name all hooks to allowlist");
	return locked(`${resolve(path)}.lock`, () => {
		let old: Record<string, string> = {};
		try { old = manifest(path); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const root = realpathSync(dirname(resolve(path)));
		const next = Object.fromEntries([...new Set(names)].sort().map((name) => [name, digest(root, name)]));
		const diff = [...new Set([...Object.keys(old), ...Object.keys(next)])].sort().flatMap((name) => old[name] === next[name] ? [] : [
			...(Object.hasOwn(old, name) ? [`- ${name} ${old[name]}`] : []),
			...(Object.hasOwn(next, name) ? [`+ ${name} ${next[name]}`] : []),
		]);
		if (diff.length) atomicWrite(path, `${JSON.stringify(next, null, "\t")}\n`);
		return diff;
	});
}
