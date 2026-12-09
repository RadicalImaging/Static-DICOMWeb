import fs from "fs";
import must from "must";
import asyncIteratorToBuffer from "../../lib/asyncIterableToBuffer.js";

describe("asyncIterableToBuffer", () => {
  let dicomp10stream;

  beforeEach(async () => {
    dicomp10stream = fs.createReadStream(
      `${TEST_DATA_PATH}/dcm/Juno/1.3.6.1.4.1.25403.345050719074.3824.20170125113606.8`,
    );
  });

  it('copies child elements correctly', async () => {
    const buffer = await asyncIteratorToBuffer(dicomp10stream);
    const dest = new Uint8Array(132);
    // D character in DICM prefix
    must(buffer[128]).be.eql(68);
    buffer.copy(dest, 0, 0, 132);
    // Should have copied

    expect(dest[128]).toEqual(buffer[128]);
  });

  it('re-assembles buffers correctly', async () => {
    const buffer = await asyncIteratorToBuffer(dicomp10stream);
    const start = 3215 + 8;
    const len = 526728 - start;

    const subBuffer = buffer.slice(start, start + len);
    for (let i = 0; i < len; i++) {
      const bufVal = buffer[i + start];
      const subVal = subBuffer[i];
      if (bufVal != subVal) {
        console.log(
          `At position ${i} relative to ${start} buffer is ${bufVal} but subVal is ${subVal}`
        );
      }
      expect(buffer[i + start]).toEqual(subBuffer[i]);
    }
  });
});

describe("StreamingBuffer acts as a Buffer", () => {
  const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const streaming = () =>
    asyncIteratorToBuffer([[0, 4], [4, 7], [7]].map(([s, e]) => Buffer.from(bytes.subarray(s, e))));

  it("adjusts subarray and slice positions as a native Buffer does", async () => {
    const buffer = await streaming();
    for (const [start, end] of [[2, 6], [5, 99], [-3, undefined], [-99, 3], [6, 2], [10, 12], [3]]) {
      const expected = Array.from(bytes.subarray(start, end));
      must(Array.from(buffer.subarray(start, end))).eql(expected);
      must(Array.from(buffer.slice(start, end))).eql(expected);
    }
  });

  it("returns a view from subarray inside one chunk", async () => {
    const buffer = await streaming();
    buffer.subarray(4, 6)[0] = 42;
    must(buffer[4]).eql(42);
  });

  it("copies only to srcEnd, and returns the number of bytes copied", async () => {
    const buffer = await streaming();
    const target = new Uint8Array(8);
    must(buffer.copy(target, 1, 2, 7)).eql(5);
    must(Array.from(target)).eql([0, 2, 3, 4, 5, 6, 0, 0]);
    must(buffer.copy(target, 6, 0)).eql(2);
  });
});
