import { expect, test } from "bun:test";
import { validateInventory } from "../scripts/license-check";
const inventory = await Bun.file(
	new URL("../license-inventory.json", import.meta.url),
).json();
const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
test("license gate rejects unreviewed incorporation, dependency, short pin, misleading use and install hooks", () => {
	expect(() => validateInventory(inventory, pkg)).not.toThrow();
	for (const mutation of [
		(i: any) =>
			i.incorporatedFiles.push({
				source: "Apache file without preserved terms/NOTICE",
			}),
		(i: any) => i.npmDependencies.push("unreviewed"),
		(i: any) => (i.references[0].commit = "short-sha"),
		(i: any) => (i.references[0].incorporated = true),
		(i: any) => (i.references[0].terms = null),
		(i: any) => i.references.pop(),
	]) {
		const copy = structuredClone(inventory);
		mutation(copy);
		expect(() => validateInventory(copy, pkg)).toThrow();
	}
	expect(() =>
		validateInventory(inventory, {
			...pkg,
			dependencies: { unreviewed: "latest" },
		}),
	).toThrow();
	expect(() =>
		validateInventory(inventory, {
			...pkg,
			scripts: { ...pkg.scripts, postinstall: "unreviewed command" },
		}),
	).toThrow();
});
