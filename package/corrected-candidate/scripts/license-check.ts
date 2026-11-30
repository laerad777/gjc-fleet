import { demand } from "../src/core";

export function validateInventory(inventory: any, pkg: any): void {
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
			Object.keys(pkg.devDependencies ?? {}).length === 0,
		"DEPENDENCY_REVIEW_REQUIRED",
		"New dependencies need explicit resolved license and supply-chain review",
	);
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
	for (const ref of inventory.references)
		demand(
			/^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(
				ref.repository,
			) &&
				/^[a-f0-9]{40}$/.test(ref.commit) &&
				ref.use === "reference-only" &&
				ref.incorporated === false &&
				typeof ref.terms === "string",
			"REFERENCE_PROVENANCE",
			"Reference full pins/use/terms must remain explicit; no Apache-to-MIT relabeling",
		);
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
	validateInventory(inventory, pkg);
	const license = await Bun.file("LICENSE").text();
	const notice = await Bun.file("NOTICE.md").text();
	demand(
		license.includes("Permission is hereby granted") &&
			license.includes('THE SOFTWARE IS PROVIDED "AS IS"'),
		"LICENSE_COPY",
		"Original MIT license text required",
	);
	for (const ref of inventory.references)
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
