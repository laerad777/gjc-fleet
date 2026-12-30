import { demand, object } from "../src/core";

const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const REPOSITORY = /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;
const COMMIT = /^[a-f0-9]{40}$/;

/** Resolved packages of bun.lock: key -> { name, version, integrity, deps }. */
function parseLock(lockText: string): { roots: Map<string, string>; packages: Map<string, { name: string; version: string; integrity: string; deps: string[] }> } {
	const packages = new Map<string, { name: string; version: string; integrity: string; deps: string[] }>();
	const line = /^\s*"([^"]+)": \["(@?[^"@]+)@([^"]+)", "", (\{.*\}), "(sha512-[^"]+)"\],?\s*$/;
	for (const raw of lockText.split(/\r?\n/)) {
		const m = line.exec(raw);
		if (!m) continue;
		demand(!packages.has(m[1]!), "LOCKFILE_DUPLICATE", "bun.lock lists a package key twice");
		const meta = JSON.parse(m[4]!);
		packages.set(m[1]!, { name: m[2]!, version: m[3]!, integrity: m[5]!, deps: Object.keys({ ...meta.dependencies, ...meta.optionalDependencies, ...meta.peerDependencies }) });
	}
	const root = /"devDependencies": \{([^}]*)\}/.exec(lockText);
	demand(root !== null, "LOCKFILE_FORMAT", "bun.lock workspace devDependencies not found");
	const roots = new Map<string, string>();
	for (const m of root[1]!.matchAll(/"([^"]+)":\s*"([^"]+)"/g)) {
		demand(!roots.has(m[1]!), "LOCKFILE_DUPLICATE", "bun.lock lists a root dependency twice");
		roots.set(m[1]!, m[2]!);
	}
	return { roots, packages };
}

function validateNoticePins(notice: string, references: ReadonlyMap<string, string>): void {
	const table = notice.split(/^## /m).find((section) => /^Reference-only sources\r?\n/.test(section));
	const seen = new Set<string>();
	for (const row of (table ?? "").matchAll(/^\|[ \t]*(https:\/\/[^\s|]+)[ \t]*\|[ \t]*([a-f0-9]{40})[ \t]*\|/gm)) {
		const repository = row[1]!.toLowerCase();
		demand(!seen.has(repository) && references.get(repository) === row[2], "NOTICE_PIN", "NOTICE reference rows must match exact inventory repository and commit pairs");
		seen.add(repository);
	}
	demand(seen.size === references.size, "NOTICE_PIN", "NOTICE must list every inventory reference pair");
}

export function validateInventory(inventory: any, pkg: any, lockText: string, notice: string): void {
	demand(
		inventory?.schemaVersion === 1 &&
			inventory.originalCodeLicense === "MIT" &&
			pkg.license === "MIT",
		"LICENSE_SCHEMA",
		"Original code license and inventory schema must match",
	);
	demand(
		Array.isArray(inventory.npmDependencies) &&
			inventory.npmDependencies.length === 0 &&
			Object.keys(pkg.dependencies ?? {}).length === 0 &&
			Object.keys(pkg.optionalDependencies ?? {}).length === 0 &&
			Object.keys(pkg.peerDependencies ?? {}).length === 0,
		"DEPENDENCY_REVIEW_REQUIRED",
		"New dependencies need explicit resolved license and supply-chain review",
	);
	// Dev dependencies (typecheck only): the whole resolved bun.lock closure must equal the reviewed inventory.
	const lock = parseLock(lockText);
	const devs = pkg.devDependencies ?? {};
	demand(
		JSON.stringify([...lock.roots].sort()) === JSON.stringify(Object.entries(devs).sort()),
		"LOCKFILE_MISMATCH",
		"bun.lock workspace devDependencies must equal package.json exactly",
	);
	const closure = new Map<string, { name: string; version: string; integrity: string }>();
	const walk = (name: string) => {
		const entry = lock.packages.get(name);
		demand(entry !== undefined, "LOCKFILE_MISMATCH", "bun.lock is missing a resolved dev dependency");
		demand(entry!.name === name || name.endsWith("/" + entry!.name), "LOCKFILE_MISMATCH", "bun.lock package key must resolve to the same package name");
		if (closure.has(name)) return;
		closure.set(name, entry!);
		for (const dep of entry!.deps) walk(dep);
	};
	for (const name of Object.keys(devs)) {
		demand(/^\d+\.\d+\.\d+$/.test(String(devs[name])), "DEPENDENCY_REVIEW_REQUIRED", "Dev dependencies need an exact pin");
		walk(name);
		demand(lock.packages.get(name)?.version === devs[name], "LOCKFILE_MISMATCH", "bun.lock resolved version must equal the exact package.json pin");
	}
	const reviewed: any[] = inventory.npmDevDependencies ?? [];
	demand(Array.isArray(inventory.npmDevDependencies) || Object.keys(devs).length === 0, "DEPENDENCY_REVIEW_REQUIRED", "npmDevDependencies inventory required");
	demand(new Set(reviewed.map((d) => d.name)).size === reviewed.length, "DEPENDENCY_REVIEW_REQUIRED", "Duplicate inventory entry");
	demand(reviewed.length === closure.size, "DEPENDENCY_REVIEW_REQUIRED", "Inventory must list exactly the resolved dev dependency closure");
	for (const d of reviewed) {
		const entry = closure.get(d.name);
		demand(d.direct === Object.prototype.hasOwnProperty.call(devs, d.name), "DEPENDENCY_REVIEW_REQUIRED", "Inventory direct flag must match package.json devDependencies");
		demand(
			entry !== undefined &&
				entry.name === d.name &&
				entry.version === d.version &&
				entry.integrity === d.integrity &&
				INTEGRITY.test(d.integrity) &&
				typeof d.terms === "string" &&
				/[A-Za-z]{2}/.test(d.terms.trim()),
			"DEPENDENCY_REVIEW_REQUIRED",
			"Dev dependency inventory entry must match bun.lock name, version and integrity, with a non-empty license terms",
		);
	}
	demand(
		Array.isArray(inventory.incorporatedFiles) &&
			inventory.incorporatedFiles.length === 0,
		"INCORPORATION_REVIEW_REQUIRED",
		"Actual incorporation requires per-file terms, original notices, modification markings and distribution license/NOTICE copies before acceptance",
	);
	demand(
		Array.isArray(inventory.references) && inventory.references.length === 6,
		"REFERENCE_INVENTORY",
		"Six fixed research references must be retained",
	);
	const references = new Map<string, string>();
	const commits = new Set<string>();
	for (const ref of inventory.references as unknown[]) {
		object(ref);
		demand(
			typeof ref.repository === "string" && REPOSITORY.test(ref.repository) &&
				typeof ref.commit === "string" && COMMIT.test(ref.commit) &&
				ref.use === "reference-only" &&
				ref.incorporated === false &&
				typeof ref.terms === "string",
			"REFERENCE_PROVENANCE",
			"Reference full pins/use/terms must remain explicit; no Apache-to-MIT relabeling",
		);
		const repository = ref.repository.toLowerCase();
		demand(!references.has(repository) && !commits.has(ref.commit), "REFERENCE_INVENTORY", "Six distinct research references must be retained");
		references.set(repository, ref.commit);
		commits.add(ref.commit);
	}
	validateNoticePins(notice, references);
	demand(
		!("preinstall" in (pkg.scripts ?? {})) &&
			!("postinstall" in (pkg.scripts ?? {})) &&
			!("install" in (pkg.scripts ?? {})),
		"SUPPLY_CHAIN_REVIEW",
		"Install lifecycle scripts require review",
	);
}
if (import.meta.main) {
	const pkg = await Bun.file("package.json").json();
	const inventory = await Bun.file("license-inventory.json").json();
	const notice = await Bun.file("NOTICE.md").text();
	validateInventory(inventory, pkg, await Bun.file("bun.lock").text(), notice);
	const license = await Bun.file("LICENSE").text();
	demand(
		license.includes("Permission is hereby granted") &&
			license.includes('THE SOFTWARE IS PROVIDED "AS IS"'),
		"LICENSE_COPY",
		"Original MIT license text required",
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
