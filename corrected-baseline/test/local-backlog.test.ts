import { test, expect } from "bun:test";
import { classify } from "../scripts/local-backlog";

test("backlog classification never promotes report prose or missing receipts", () => {
 expect(classify("report", "CLEAN tests passed")).toBe("unknown_missing_receipt");
 expect(classify("report", "CLEAN", {})).toBe("unknown_missing_receipt");
 expect(classify("report", "", { status: "completed" })).toBe("unknown_missing_receipt");
 expect(classify("c710e792", "CLEAN", { status: "completed" })).toBe("excluded_no_fix");
 expect(classify("run", "partial", { status: "failed", failureCode: "provider_quota_429" })).toBe("blocked_quota");
 expect(classify("run", "done", { status: "in_flight" })).toBe("unresolved_in_flight");
 expect(classify("run", "CLEAN", { status: "completed" })).toBe("collected_unverified");
});
