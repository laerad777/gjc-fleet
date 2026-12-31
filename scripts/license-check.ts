import { join, resolve } from "node:path";
import { demand } from "../src/core";

const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

interface LockPackage {
	name: string;
	version: string;
	integrity: string;
	deps: string[];
}

interface LockData {
	roots: Record<string, string>;
	packages: Map<string, LockPackage>;
}

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Resolved packages of bun.lock: key -> { name, version, integrity, deps }. */
function parseLock(lockText: string): LockData {
	const text = stripBom(lockText);
	const packages = new Map<string, LockPackage>();
	const line = /^\s*"([^"]+)": \["(@?[^"@]+)@([^"]+)", "", (\{.*\}), "(sha512-[^"]+)"\],?\s*$/;
	for (const raw of text.split(/\r\n|\n|\r/)) {
		const m = line.exec(raw);
		if (!m) continue;
		demand(!packages.has(m[1]!), "LOCKFILE_DUPLICATE", "bun.lock lists a package key twice");
		let parsedMeta: unknown;
		try {
			parsedMeta = JSON.parse(m[4]!);
		} catch {
			demand(false, "LOCKFILE_FORMAT", "bun.lock package metadata is not valid JSON");
		}
		const meta = asRecord(parsedMeta);
		demand(meta !== undefined, "LOCKFILE_FORMAT", "bun.lock package metadata must be an object");
		const deps = asRecord(meta!.dependencies) ?? {};
		const optionalDeps = asRecord(meta!.optionalDependencies) ?? {};
		packages.set(m[1]!, {
			name: m[2]!,
			version: m[3]!,
			integrity: m[5]!,
			deps: Object.keys({ ...deps, ...optionalDeps }),
		});
	}
	const root = /"devDependencies":\s*\{([^}]*)\}/.exec(text);
	demand(root !== null, "LOCKFILE_FORMAT", "bun.lock workspace devDependencies not found");
	const roots: Record<string, string> = {};
	for (const m of root![1]!.matchAll(/"([^"]+)":\s*"([^"]+)"/g)) roots[m[1]!] = m[2]!;
	return { roots, packages };
}

export function validateInventory(inventory: unknown, pkg: unknown, lockText: string): void {
	const inv = asRecord(inventory);
	const manifest = asRecord(pkg);
	demand(
		inv !== undefined &&
			manifest !== undefined &&
			inv.schemaVersion === 1 &&
			inv.originalCodeLicense === "MIT" &&
			manifest.license === "MIT",
		"LICENSE_SCHEMA",
		"Original code license and inventory schema must match",
	);
	const dependencies = manifest!.dependencies === undefined ? {} : asRecord(manifest!.dependencies);
	demand(
		Array.isArray(inv!.npmDependencies) &&
			inv!.npmDependencies.length === 0 &&
			dependencies !== undefined &&
			Object.keys(dependencies).length === 0,
		"DEPENDENCY_REVIEW_REQUIRED",
		"New dependencies need explicit resolved license and supply-chain review",
	);
	// Dev dependencies (typecheck only): the whole resolved bun.lock closure must equal the reviewed inventory.
	const lock = parseLock(lockText);
	const devs = manifest!.devDependencies === undefined ? {} : asRecord(manifest!.devDependencies);
	demand(devs !== undefined, "DEPENDENCY_REVIEW_REQUIRED", "package.json devDependencies must be an object");
	demand(
		JSON.stringify(Object.entries(lock.roots).sort()) === JSON.stringify(Object.entries(devs!).sort()),
		"LOCKFILE_MISMATCH",
		"bun.lock workspace devDependencies must equal package.json exactly",
	);
	const closure = new Map<string, LockPackage>();
	const walk = (name: string) => {
		const entry = lock.packages.get(name);
		demand(entry !== undefined, "LOCKFILE_MISMATCH", "bun.lock is missing a resolved dev dependency");
		demand(entry!.name === name || name.endsWith("/" + entry!.name), "LOCKFILE_MISMATCH", "bun.lock package key must resolve to the same package name");
		if (closure.has(name)) return;
		closure.set(name, entry!);
		for (const dep of entry!.deps) walk(dep);
	};
	for (const name of Object.keys(devs!)) {
		demand(/^\d+\.\d+\.\d+$/.test(String(devs![name])), "DEPENDENCY_REVIEW_REQUIRED", "Dev dependencies need an exact pin");
		walk(name);
		demand(lock.packages.get(name)?.version === devs![name], "LOCKFILE_MISMATCH", "bun.lock resolved version must equal the exact package.json pin");
	}
	demand(
		lock.packages.size === closure.size,
		"LOCKFILE_MISMATCH",
		"bun.lock must not contain unreferenced package entries",
	);
	const rawReviewed = inv!.npmDevDependencies;
	demand(
		Array.isArray(rawReviewed) || (rawReviewed === undefined && Object.keys(devs!).length === 0),
		"DEPENDENCY_REVIEW_REQUIRED",
		"npmDevDependencies inventory required",
	);
	const reviewed: unknown[] = Array.isArray(rawReviewed) ? rawReviewed : [];
	const seenNames = new Set<string>();
	demand(reviewed.length === closure.size, "DEPENDENCY_REVIEW_REQUIRED", "Inventory must list exactly the resolved dev dependency closure");
	for (const item of reviewed) {
		const d = asRecord(item);
		demand(d !== undefined && typeof d.name === "string", "DEPENDENCY_REVIEW_REQUIRED", "Invalid dev dependency inventory entry");
		demand(!seenNames.has(d!.name as string), "DEPENDENCY_REVIEW_REQUIRED", "Duplicate inventory entry");
		seenNames.add(d!.name as string);
		const entry = closure.get(d!.name as string);
		demand(
			entry !== undefined &&
				entry.name === d!.name &&
				entry.version === d!.version &&
				entry.integrity === d!.integrity &&
				typeof d!.integrity === "string" &&
				INTEGRITY.test(d!.integrity) &&
				typeof d!.terms === "string" &&
				/[A-Za-z]{2}/.test(d!.terms.trim()),
			"DEPENDENCY_REVIEW_REQUIRED",
			"Dev dependency inventory entry must match bun.lock name, version and integrity, with a non-empty license terms",
		);
	}
	demand(
		Array.isArray(inv!.incorporatedFiles) &&
			inv!.incorporatedFiles.length === 0,
		"INCORPORATION_REVIEW_REQUIRED",
		"Actual incorporation requires per-file terms, original notices, modification markings and distribution license/NOTICE copies before acceptance",
	);
	demand(
		Array.isArray(inv!.references) && inv!.references.length === 6,
		"REFERENCE_INVENTORY",
		"Six fixed research references must be retained",
	);
	for (const rawRef of inv!.references as unknown[]) {
		const ref = asRecord(rawRef);
		demand(
			ref !== undefined &&
				typeof ref.repository === "string" &&
				/^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(
					ref.repository,
				) &&
				typeof ref.commit === "string" &&
				/^[a-f0-9]{40}$/.test(ref.commit) &&
				ref.use === "reference-only" &&
				ref.incorporated === false &&
				typeof ref.terms === "string",
			"REFERENCE_PROVENANCE",
			"Reference full pins/use/terms must remain explicit; no Apache-to-MIT relabeling",
		);
	}
	const scripts = manifest!.scripts === undefined ? {} : asRecord(manifest!.scripts);
	demand(
		scripts !== undefined &&
			!("preinstall" in scripts) &&
			!("postinstall" in scripts) &&
			!("install" in scripts),
		"SUPPLY_CHAIN_REVIEW",
		"Install lifecycle scripts require review",
	);
}
if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const readText = async (name: string) => stripBom(await Bun.file(join(root, name)).text());
	const pkg: unknown = JSON.parse(await readText("package.json"));
	const inventory: unknown = JSON.parse(await readText("license-inventory.json"));
	validateInventory(inventory, pkg, await readText("bun.lock"));
	const license = await readText("LICENSE");
	const notice = await readText("NOTICE.md");
	demand(
		license.includes("Permission is hereby granted") &&
			license.includes('THE SOFTWARE IS PROVIDED "AS IS"'),
		"LICENSE_COPY",
		"Original MIT license text required",
	);
	const references = (inventory as { references: Array<{ commit: string }> }).references;
	for (const ref of references)
		demand(
			notice.includes(ref.commit),
			"NOTICE_PIN",
			"Readable NOTICE must preserve each exact source pin",
		);
	console.log(
		JSON.stringify({
			ok: true,
			npmDependencies: 0,
			incorporatedFiles: 0,
			references: 6,
			apacheCodeIncorporated: false,
			legalAudit: false,
		}),
	);
}
