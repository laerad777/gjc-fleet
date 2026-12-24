import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outputPath } from "./files";

test("outputPath refuses the Windows console device names", () => {
	for (const name of ["CONIN$", "CONOUT$", "conin$", "ConOut$.md", "CONIN$.report.txt"])
		expect(() => outputPath(join(tmpdir(), name))).toThrow("unsafe output filename");
	for (const name of ["conin.md", "conout$x", "my-CONIN$", "con$"])
		expect(() => outputPath(join(tmpdir(), name))).not.toThrow();
});
