import { expect, test } from "bun:test";
import { FleetBase } from "../src/fleet/base";

class Probe extends FleetBase {
	check(task: any, channel: any, discovery: any, allowIncomplete = false) {
		return this.validApprovalDiscovery(task, channel, discovery, allowIncomplete);
	}
}
const probe = new Probe({} as any);
const task = { sessionId: "s1", input: { approvalContract: "sdk-ui-waiter-v1" } };
const channel = { context: { sessionAuthority: { endpointGeneration: 1 } } };
const base = { contract: "sdk-ui-waiter-v1", sessionId: "s1", complete: true, questions: [] as unknown[], consumed: [] as unknown[], evidence: { coverage: "controlled" } };

// A malformed discovery from the UI backend must be refused with a classified FleetError, never a raw TypeError.
test("malformed approval discovery shapes are refused with APPROVAL_* codes", () => {
	const cases: Array<[string, any, string]> = [
		["null discovery", null, "APPROVAL_DISCOVERY"],
		["null question", { ...base, questions: [null] }, "APPROVAL_AUTHORITY"],
		["primitive question", { ...base, questions: [7] }, "APPROVAL_AUTHORITY"],
		["null consumed", { ...base, consumed: [null] }, "APPROVAL_AUTHORITY"],
	];
	for (const [, discovery, code] of cases)
		expect(() => probe.check(task, channel, discovery)).toThrow(expect.objectContaining({ code }));
});
