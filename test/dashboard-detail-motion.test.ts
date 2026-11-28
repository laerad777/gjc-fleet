import { expect, test } from "bun:test";
import { DASHBOARD_HTML } from "../src/dashboard-page";

test("dashboard detail uses the sheet fade without a desktop or mobile entrance delay", () => {
	const css = DASHBOARD_HTML.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
	const detailRules = [...css.matchAll(/(?:^|\n)(?:#sheet\.on )?\.dwrap\s*\{([^{}]*)\}/g)];
	expect(detailRules.length).toBeGreaterThanOrEqual(2); // Desktop and mobile layout rules.
	for (const [, declarations] of detailRules) {
		expect(declarations).not.toMatch(/(?:^|;)\s*(?:opacity|translate|transform|transition(?:-[\w-]+)?|animation(?:-[\w-]+)?)\s*:/i);
	}

	const sheet = css.match(/(?:^|\n)#sheet\s*\{([^{}]*)\}/)?.[1] ?? "";
	expect(sheet).toMatch(/(?:^|;)\s*transition\s*:\s*opacity\b/);
	expect(css).toMatch(/(?:^|\n)#sheet\.on\s*\{[^{}]*\bopacity\s*:\s*1\b/);
});
