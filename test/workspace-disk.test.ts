import { expect, test } from "bun:test";
import { workspaceDisk } from "../src/admission";

const disk = (path: string) => ({ path, total: 1, used: 0 });

test("longest mount uses normalized length and keeps the first disk on ties", () => {
	const first = disk("C:/İ");
	const equal = disk("c:\\i\u0307");
	const deeper = disk("c:/i\u0307/child");
	const root = "C:\\İ\\child\\work";
	expect(workspaceDisk(root, [disk("C:"), first, equal])).toBe(first);
	expect(workspaceDisk(root, [first, deeper, equal])).toBe(deeper);
});

test("POSIX mounts respect component boundaries, including empty and trailing separators", () => {
	const trailing = disk("/srv/app/");
	expect(workspaceDisk("/srv/app/work", [disk("/"), disk("/srv/app"), trailing, disk("/srv/app/wo")])).toBe(trailing);
	const empty = disk("");
	expect(workspaceDisk("/abs", [empty])).toBeUndefined();
	expect(workspaceDisk("relative", [empty])).toBeUndefined();
});
