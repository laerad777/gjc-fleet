import { expect, test } from "bun:test";
import { FleetError } from "../src/core";
import { publicExportFailure } from "../src/result-export";

test("publicExportFailure redacts a pwd= assignment like password=/passwd=", () => {
	const line = publicExportFailure(
		"task-1",
		new FleetError("EXPORT_REQUIRED_MISSING", "Required deliverable missing: db cfg pwd=hunter2-secret end"),
	);
	const json = JSON.parse(line) as { ok: false; error: string };
	expect(json.error).toContain("pwd=[redacted]");
	expect(json.error).not.toContain("hunter2");
});
