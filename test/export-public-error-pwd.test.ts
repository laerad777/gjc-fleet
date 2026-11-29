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

test("publicExportFailure redacts JSON pwd keys and keeps pwd paths/text", () => {
	const line = publicExportFailure(
		"task-1",
		new FleetError("EXPORT_REQUIRED_MISSING", 'cfg {"pwd":"hunter2-secret"} ran pwd: /srv/a/pwdfile cwd=/x'),
	);
	const json = JSON.parse(line) as { ok: false; error: string };
	expect(json.error).not.toContain("hunter2");
	expect(json.error).toContain('"pwd":"[redacted]"');
	expect(json.error).toContain("pwd: /srv/a/pwdfile cwd=/x");
});
