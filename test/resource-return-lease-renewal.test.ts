import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore } from "../src/store";

test("return pacing: a late renewal retires only its own pass across a clock correction", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-return-renewal-"));
	const path = join(dir, "state.sqlite");
	const store = new FleetStore(path);
	try {
		expect(store.claimResourceReturnNode("node", "first")).toBe(true);
		const first = store.resourceReturnNode("node")!;
		expect(store.renewResourceReturnNode("node", "first", () => first.expires - 1)).toBe(true);
		const renewed = store.resourceReturnNode("node")!;
		expect(renewed.expires).toBeGreaterThan(first.expires);
		expect(store.renewResourceReturnNode("node", "first", () => renewed.expires)).toBe(false);
		const other = new FleetStore(path);
		try {
			expect(other.resourceReturnNode("node")).toBeNull();
			expect(other.renewResourceReturnNode("node", "first", () => first.expires)).toBe(false);
			expect(other.claimResourceReturnNode("node", "next")).toBe(true);
			const next = other.resourceReturnNode("node")!;
			expect(store.renewResourceReturnNode("node", "first", () => next.expires + 1)).toBe(false);
			store.releaseResourceReturnNode("node", "first");
			expect(other.resourceReturnNode("node")).toEqual(next);
			expect(other.renewResourceReturnNode("node", "next", () => next.expires - 1)).toBe(true);
		} finally {
			other.close();
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
