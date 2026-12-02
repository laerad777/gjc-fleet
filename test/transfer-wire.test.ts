import { expect, test } from "bun:test";
import { parseWire, serializeWire, wireText, WIRE_LIMIT } from "../src/transfer-wire";

test("wire serializer accepts an exact byte limit and rejects one extra UTF-8 byte", () => {
	const value = "é".repeat((WIRE_LIMIT - 2) / 2);
	expect(Buffer.byteLength(serializeWire(value), "utf8")).toBe(WIRE_LIMIT);
	expect(() => serializeWire(value + "x")).toThrow("delivery_limit");
});

test("malformed UTF-8 bytes are refused as invalid_wire_data, not a raw decoder TypeError", () => {
	expect(() => parseWire(new Uint8Array([0xff]))).toThrow("invalid_wire_data");
	expect(() => parseWire(new Uint8Array([0x22, 0x80, 0x22]))).toThrow("invalid_wire_data");
	expect(() => wireText(new Uint8Array([0xc3]))).toThrow("invalid_wire_data");
});

test("whitespace scan costs no regex execution or single-character allocation per element", () => {
	const fixture = "[" + Array.from({ length: 20_000 }, (_, i) => String(i % 100)).join(",") + "]";
	const realTest = RegExp.prototype.test;
	let tests = 0;
	RegExp.prototype.test = function (this: RegExp, value: string) {
		tests++;
		return realTest.call(this, value);
	};
	try {
		expect(parseWire(fixture)!.length).toBe(20_000);
	} finally {
		RegExp.prototype.test = realTest;
	}
	expect(tests).toBe(0);
});

test("only the four JSON whitespace characters separate tokens", () => {
	expect(parseWire(' \t\r\n{"k" : [ 1 , -2.5e3 ] }\r\n\t ')).toEqual({ k: [1, -2500] });
	for (const separator of ["\u000b", "\u000c", "\u00a0", "\u2028", "\u0000"]) {
		expect(() => parseWire("[1" + separator + ",2]")).toThrow("invalid_wire_data");
	}
});

test("wire frames roundtrip nested data on both string and byte paths", () => {
	const value = { payload: ["", "é😀\n", { enabled: true, size: 0 }], receipt: null };
	const frame = serializeWire(value);
	expect(parseWire(frame)).toEqual(value);
	// Only the input view is the frame, not the bytes before or after it.
	const padded = Buffer.from(`!${frame}!`);
	expect(parseWire(padded.subarray(1, -1))).toEqual(value);
});

test("wire decoder accepts exactly WIRE_LIMIT bytes, rejects one byte more", () => {
	const bytes = Buffer.alloc(WIRE_LIMIT + 1, 0x78);
	bytes[0] = bytes[WIRE_LIMIT - 1] = 0x22;
	const decoded: string = parseWire(bytes.subarray(0, WIRE_LIMIT));
	expect(decoded.length).toBe(WIRE_LIMIT - 2);
	expect(decoded.indexOf("x")).toBe(0);
	expect(decoded.lastIndexOf("x")).toBe(WIRE_LIMIT - 3);
	expect(() => parseWire(bytes)).toThrow(/^delivery_limit$/);
});
