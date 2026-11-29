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
