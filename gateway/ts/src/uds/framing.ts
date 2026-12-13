import { invalid } from "../core/protocol.js";

function check(length: number) {
  if (!length || length > 9 << 20) invalid("invalid frame length");
}

export function prefix(bytes: Uint8Array) {
  check(bytes.byteLength);
  const data = Buffer.allocUnsafe(4 + bytes.byteLength);
  data.writeUInt32BE(bytes.byteLength);
  data.set(bytes, 4);
  return data;
}

export async function* frames(source: AsyncIterable<Buffer>) {
  const header = Buffer.allocUnsafe(4);
  let target = header;
  let offset = 0;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const copied = chunk.copy(target, offset, start);
      offset += copied;
      start += copied;
      if (offset !== target.length) continue;
      offset = 0;
      if (target === header) {
        const length = header.readUInt32BE();
        check(length);
        target = Buffer.allocUnsafe(length);
      } else {
        yield target;
        target = header;
      }
    }
  }
  if (target !== header || offset) invalid("truncated frame");
}
