// A file mode sets no Windows ACL: a database directory Fleet creates must not keep its parent's readers.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore } from "../src/store";

const windowsOnly = test.skipIf(process.platform !== "win32");
const USERS = "*S-1-5-32-545";

function icacls(...args: string[]): void {
	const result = Bun.spawnSync([join(process.env.SystemRoot!, "System32", "icacls.exe"), ...args]);
	if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString());
}
/** The SDDL of one file or directory: locale independent, unlike the icacls listing. */
function sddl(path: string, into: string): string {
	icacls(path, "/save", into);
	return readFileSync(into, "utf16le");
}
/** BUILTIN\Users in an ACE, by its SDDL alias. */
const usersAce = /;;;BU\)/;

windowsOnly("a new database directory and everything in it leave the parent's readers out", () => {
	const parent = mkdtempSync(join(tmpdir(), "fleet-acl-"));
	try {
		icacls(parent, "/grant", `${USERS}:(OI)(CI)(RX)`);
		const directory = join(parent, "new", "state");
		const store = new FleetStore(join(directory, "fleet.db"));
		try {
			writeFileSync(join(directory, "later.txt"), "x");
			for (const file of ["", "fleet.db", "fleet.db-wal", "later.txt"])
				expect([file, usersAce.test(sddl(join(directory, file), join(parent, "acl.txt")))]).toEqual([file, false]);
		} finally {
			store.close();
		}
		// The current user keeps access: the store opens again.
		new FleetStore(join(directory, "fleet.db")).close();
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

windowsOnly("an existing directory keeps the ACL its operator gave it", () => {
	const parent = mkdtempSync(join(tmpdir(), "fleet-acl-"));
	try {
		icacls(parent, "/grant", `${USERS}:(OI)(CI)(RX)`);
		const directory = join(parent, "existing");
		mkdirSync(directory);
		new FleetStore(join(directory, "fleet.db")).close();
		expect(usersAce.test(sddl(join(directory, "fleet.db"), join(parent, "acl.txt")))).toBe(true);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});
