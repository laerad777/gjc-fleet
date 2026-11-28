import { expect, test } from "bun:test";
import { deliverableField, type DeliverableView } from "../src/work-unit";

const collected: DeliverableView = {
	kind: "report_collected",
	reason: null,
	basis: "role_tag",
	role: "review",
	label: "Report collected",
	verified: false,
	reportPath: "review.md",
	reportSha256: "a".repeat(64),
	reportBytes: 24,
	repoId: "repo",
	headCommit: "b".repeat(40),
	branch: "review-branch",
	subjectTaskId: "subject-task",
	verdict: "clean",
	recordDigest: "c".repeat(64),
	recordedAt: "2026-02-01T12:00:00.000Z",
};

test("deliverable is omitted when the view is disabled or lacks the requested task", () => {
	const withoutViews = deliverableField(undefined, "review");
	const empty = deliverableField(new Map(), "review");
	const otherTaskOnly = deliverableField(new Map([["other", collected]]), "review");
	for (const fields of [withoutViews, empty, otherTaskOnly]) {
		expect(fields).toStrictEqual({});
		expect(Object.hasOwn(fields, "deliverable")).toBe(false);
	}
});

test("only the selected task's deliverable is added, without promoting a verdict to verification", () => {
	const classified: DeliverableView = {
		...collected,
		basis: "operator_classified",
		role: "report",
		verdict: null,
		branch: null,
		subjectTaskId: null,
		actor: "fixture-operator",
		osUser: "fixture-user",
		host: "fixture-host",
	};
	const views = new Map([["review", collected], ["report", classified]]);
	expect(deliverableField(views, "review")).toStrictEqual({ deliverable: collected });
	expect(deliverableField(views, "report")).toStrictEqual({ deliverable: classified });
	expect(deliverableField(views, "review").deliverable?.verified).toBe(false);
	expect(Object.hasOwn(deliverableField(views, "review").deliverable!, "actor")).toBe(false);
});
