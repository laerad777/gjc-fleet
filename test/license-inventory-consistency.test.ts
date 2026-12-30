import { expect, test } from "bun:test";
import { validateInventory as validate } from "../scripts/license-check";
const inventory = await Bun.file(new URL("../license-inventory.json", import.meta.url)).json();
const lockText = await Bun.file(new URL("../bun.lock", import.meta.url)).text();
const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
const notice = await Bun.file(new URL("../NOTICE.md", import.meta.url)).text();
const validateInventory = (inventory: unknown, pkg: unknown, lockText: string) => validate(inventory, pkg, lockText, notice);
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
test("reference repositories must be primitive non-empty strings", () => {
	for (const value of [[inventory.references[0].repository], "", null])
		expect(() => validateInventory(mutate((i) => { i.references[0].repository = value; }), pkg, lockText)).toThrow();
});

test("NOTICE binds each full source pin to the exact canonical repository", () => {
	const [first, second] = inventory.references;
	const swapped = mutate((i) => {
		i.references[0].commit = second.commit;
		i.references[1].commit = first.commit;
	});
	expect(() => validateInventory(swapped, pkg, lockText)).toThrow("exact inventory repository and commit pairs");
	const wrongRepository = notice.replace(`| ${first.repository} |`, `| ${first.repository}-other |`);
	expect(() => validate(inventory, pkg, lockText, wrongRepository)).toThrow("exact inventory repository and commit pairs");
	const pinInProse = notice.replace(`| ${first.commit} |`, "| missing |") + `\n${first.commit}\n`;
	expect(() => validate(inventory, pkg, lockText, pinInProse)).toThrow("list every inventory reference pair");
	expect(() => validate(inventory, pkg, lockText, notice.replace(first.repository, first.repository.toUpperCase().replace("HTTPS:", "https:")).replace(/\n/g, "\r\n"))).not.toThrow();
});

test.each(["optionalDependencies", "peerDependencies"])("%s cannot bypass dependency review", (field) => {
	expect(() => validateInventory(inventory, { ...pkg, [field]: { unreviewed: "1.0.0" } }, lockText)).toThrow("New dependencies need explicit resolved license");
});

test("prototype-shaped roots count toward the exact lockfile dependency set", () => {
	const extra = lockText.replace('"devDependencies": {', '"devDependencies": {\n        "__proto__": "1.0.0",');
	expect(() => validateInventory(inventory, pkg, extra)).toThrow("must equal package.json exactly");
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
