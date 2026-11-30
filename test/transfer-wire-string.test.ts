import { expect, test } from "bun:test";
import { parseWire } from "../src/transfer-wire";

test("invalid string contents are refused as invalid_wire_data, not a raw SyntaxError", () => {
	expect(() => parseWire('"\n"')).toThrow("invalid_wire_data");
	expect(() => parseWire('"\\x"')).toThrow("invalid_wire_data");
	expect(() => parseWire('"\\u12"')).toThrow("invalid_wire_data");
});
