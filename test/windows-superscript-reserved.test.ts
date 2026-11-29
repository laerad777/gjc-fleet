import { expect, test } from "bun:test";
import { readWindowsAnchoredFile, type WindowsFileApi } from "../src/windows-reader";
import { writeWindowsInput, type WindowsWriteApi } from "../src/windows-writer";
import { safeRelative } from "../src/workspace";

// Microsoft's naming rules also reserve COM and LPT followed by a superscript 1, 2 or 3.
const names = ["COM¹", "com².txt", "LPT³", "lpt¹.log"];
const unused = new Proxy({}, { get: () => () => { throw new Error("api_must_not_be_reached"); } });

test("safeRelative refuses superscript COM/LPT device names", () => {
	for (const name of names) expect(() => safeRelative("dir/" + name)).toThrow("unsafe_relative_path");
});
test("windows reader refuses superscript COM/LPT device names before any handle is opened", () => {
	for (const name of names)
		expect(() => readWindowsAnchoredFile("C:\\root", [name], 10, unused as unknown as WindowsFileApi)).toThrow("unsafe_artifact_path");
});
test("windows writer refuses superscript COM/LPT device names before any handle is opened", () => {
	for (const name of names)
		expect(() =>
			writeWindowsInput(
				"C:\\root",
				[{ path: name, before: null, after: { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", mode: 100644, bytes: 0, contentBase64: "" } }] as never,
				unused as unknown as WindowsWriteApi,
			),
		).toThrow("unsafe_windows_component");
});
