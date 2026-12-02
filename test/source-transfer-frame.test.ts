import { expect, test } from "bun:test";
import { decodeSourceReply } from "../src/source-transfer";
import { serializeWire } from "../src/transfer-wire";

// Local transport is POSIX-only; the reply codec is platform-independent.
test("source reply accepts an empty payload and does not depend on JSON member order", () => {
	const payload = { text: "é😀", count: 0 };
	expect(decodeSourceReply(Buffer.from(serializeWire({ ok: true, value: "" })))).toBe("");
	expect(decodeSourceReply(Buffer.from(serializeWire({ value: payload, ok: true })))).toEqual(payload);
});

test("source reply distinguishes an explicit null payload from a missing value", () => {
	expect(decodeSourceReply(Buffer.from(serializeWire({ ok: true, value: null })))).toBeNull();
});

test.each([
	["empty frame", ""],
	["truncated JSON", '{"ok":true,"value":"x"'],
	["duplicate key", '{"ok":true,"value":0,"ok":true}'],
	["second frame", '{"ok":true,"value":1}\n{"ok":true,"value":0}'],
])("source reply rejects %s as invalid_wire_data", (_name, text) => {
	expect(() => decodeSourceReply(Buffer.from(text))).toThrow(/^invalid_wire_data$/);
});

test("source reply rejects malformed UTF-8 within otherwise valid JSON", () => {
	const frame = Buffer.concat([
		Buffer.from('{"ok":true,"value":"'),
		Buffer.from([0xc3]),
		Buffer.from('"}'),
	]);
	expect(() => decodeSourceReply(frame)).toThrow(/^invalid_wire_data$/);
});

test.each(["null", "[]", "0", '{"ok":false}', '{"ok":true}'])(
	"source reply rejects unexpected envelope %s as source_child_refused",
	(text) => {
		expect(() => decodeSourceReply(Buffer.from(text))).toThrow(/^source_child_refused$/);
	},
);
