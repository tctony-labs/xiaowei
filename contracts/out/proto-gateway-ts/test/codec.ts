import assert from "node:assert/strict";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { FrameSchema } from "proto-gateway-ts";
import { runCodec } from "../../../tests/codec-process.ts";
import vectors from "../../../tests/protocol-vectors.json" with { type: "json" };

const [rust, go] = process.argv.slice(2);
assert.equal(FrameSchema.typeName, "xiaowei.gateway.v1.Frame");
assert.equal(vectors.length, 25);
assert.equal(new Set(vectors.map(({ name }) => name)).size, vectors.length);

const truncated = Uint8Array.of(0x22, 0x01);
assert.throws(() => fromBinary(FrameSchema, truncated));
for (const bin of [rust, go]) {
  runCodec(bin, truncated, { caseName: "truncated Gateway frame", expectFailure: true });
}

for (const { name, hex } of vectors) {
  const wire = Uint8Array.from(Buffer.from(hex, "hex"));
  const expected = fromBinary(FrameSchema, wire);
  assert.ok(expected.body.case, name);

  // The two cycles cover all six directed pairs. Check every hop before forwarding.
  for (const [first, last] of [
    [go, rust],
    [rust, go],
  ]) {
    const path = first === go ? "Go → TS → Rust → Go" : "Rust → TS → Go → Rust";
    const caseName = `Gateway ${name}: ${path}`;
    const received = fromBinary(FrameSchema, runCodec(first, wire, { caseName }));
    assert.deepEqual(received, expected, caseName);

    const forwarded = runCodec(last, toBinary(FrameSchema, received), { caseName });
    assert.deepEqual(fromBinary(FrameSchema, forwarded), expected, caseName);

    const returned = runCodec(first, forwarded, { caseName });
    assert.deepEqual(fromBinary(FrameSchema, returned), expected, caseName);
  }
}

// Field 100 is unknown to v1. Readers must accept it without losing the known operation.
const hello = vectors.find(({ name }) => name === "hello");
assert.ok(hello);
const known = Uint8Array.from(Buffer.from(hello.hex, "hex"));
const extended = Uint8Array.of(...known, 0xa0, 0x06, 0x01);
const expected = fromBinary(FrameSchema, known);
for (const bin of [rust, go]) {
  const result = runCodec(bin, extended, { caseName: "unknown Gateway field" });
  const actual = fromBinary(FrameSchema, result, { readUnknownFields: false });
  assert.deepEqual(actual, expected);
}
assert.deepEqual(fromBinary(FrameSchema, extended, { readUnknownFields: false }), expected);
console.log(`Gateway: ${vectors.length} protocol vectors passed in all six directions.`);
