import { expect, test } from "bun:test";
import { join } from "node:path";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";
import { repositoryFixture } from "./fixtures/coordinator";

// An abandoned async body (a test that timed out keeps running) can read after afterEach closed the store.
// Reads must refuse with the same typed STORE_CLOSED as writes, not a raw "Database has closed" driver error.
test("reads after close() fail with STORE_CLOSED, not a raw driver error", async () => {
	const repo = await repositoryFixture("closed-reads-");
	const store = new FleetStore(join(repo.dir, "fleet.sqlite"), 2);
	const fleet = new Fleet(store, { localNodeId: "alpha" });
	store.close();
	const attempts: Array<() => unknown> = [() => store.task("missing"), () => store.tasks()];
	for (const attempt of attempts) {
		let caught: any;
		try {
			await attempt();
		} catch (error) {
			caught = error;
		}
		expect(caught?.code).toBe("STORE_CLOSED");
		expect(String(caught?.message)).not.toContain("Database has closed");
	}
	await expect(fleet.inspect("missing")).rejects.toMatchObject({ code: "STORE_CLOSED" });
});
