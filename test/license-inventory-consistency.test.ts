import { expect, test } from "bun:test";
import { validateInventory } from "../scripts/license-check";
const inventory = await Bun.file(new URL("../license-inventory.json", import.meta.url)).json();
const lockText = await Bun.file(new URL("../bun.lock", import.meta.url)).text();
const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
const mutate = (f: (i: any) => void) => {
	const copy = structuredClone(inventory);
	f(copy);
	return copy;
};
test("inventory direct flags must match package.json devDependencies", () => {
	expect(() => validateInventory(inventory, pkg, lockText)).not.toThrow();
	const direct = inventory.npmDevDependencies.findIndex((d: any) => d.direct);
	const transitive = inventory.npmDevDependencies.findIndex((d: any) => !d.direct);
	expect(() => validateInventory(mutate((i) => (i.npmDevDependencies[direct].direct = false)), pkg, lockText)).toThrow();
	expect(() => validateInventory(mutate((i) => (i.npmDevDependencies[transitive].direct = true)), pkg, lockText)).toThrow();
	expect(() => validateInventory(mutate((i) => delete i.npmDevDependencies[direct].direct), pkg, lockText)).toThrow();
});
test("the six references must be distinct repositories and commits", () => {
	expect(() =>
		validateInventory(
			mutate((i) => {
				i.references[1].repository = i.references[0].repository;
				i.references[1].commit = i.references[0].commit;
			}),
			pkg,
			lockText,
		),
	).toThrow();
});
test("reference repositories are distinct ignoring URL casing", () => {
	expect(() =>
		validateInventory(
			mutate((i) => {
				i.references[1].repository = i.references[0].repository.replace(
					/(github\.com\/)([a-zA-Z])/,
					(_m: string, prefix: string, c: string) => prefix + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()),
				);
			}),
			pkg,
			lockText,
		),
	).toThrow();
});
test("the six references must have distinct commits", () => {
	expect(() =>
		validateInventory(
			mutate((i) => {
				i.references[1].commit = i.references[0].commit;
			}),
			pkg,
			lockText,
		),
	).toThrow();
});
test("reference commits must be strings", () => {
	expect(() =>
		validateInventory(
			mutate((i) => {
				i.references[0].commit = [i.references[0].commit];
			}),
			pkg,
			lockText,
		),
	).toThrow();
});
