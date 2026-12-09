const { Stats } = require('./stats');
/* eslint "no-param-reassign": "off" */

const handler = {
  get(obj, key) {
    const isSymbol = typeof key == 'symbol';
    const ikey = isSymbol || parseInt(key);
    if (ikey == key) return obj.index_get(ikey);
    const handlerFunc = handler[key];
    if (handlerFunc && key != 'get') return handlerFunc(obj, key);
    if (!obj._keys[key]) {
      console.log('New call to', key);
      obj._keys[key] = true;
    }
    return obj[key];
  },

  length: obj => obj.combinedLength,
  byteLength: obj => obj.combinedLength,
};

const StreamingFunctions = {
  addChunks(chunks) {
    if (!this.chunks) this.chunks = [];
    chunks.forEach(chunk => this.chunks.push(chunk));
    this.combinedLength = 0;
    let i = 0;
    this.chunks.forEach(chunk => {
      chunk.start = this.combinedLength;
      chunk.i = i;
      i += 1;
      this.combinedLength += chunk.length;
    });
    this.lastChunk = this.chunks[0];
  },

  index_get(ikey) {
    const found = this.findChunk(ikey);
    if (!found) throw Error(`index ${ikey} not found between 0..${this.combinedLength}`);
    return found[ikey - found.start];
  },

  findChunk(ikey) {
    let i = (this.lastChunk.start <= ikey && this.lastChunk.i) || 0;
    while (i < this.chunks.length) {
      const chunk = this.chunks[i];
      if (ikey >= chunk.start && ikey < chunk.start + chunk.length) {
        this.lastChunk = chunk;
        return chunk;
      }
      i += 1;
    }
    return undefined;
  },

  /** Returns [start, end] adjusted as TypedArray.prototype.subarray does: negative from the end, clamped to the length, end >= start. */
  range(start = 0, end = this.length) {
    const { length } = this;
    const clamp = v => {
      const n = Math.trunc(v) || 0;
      return n < 0 ? Math.max(length + n, 0) : Math.min(n, length);
    };
    const s = clamp(start);
    return [s, Math.max(s, clamp(end))];
  },

  /** Returns a new Buffer that holds a copy of the bytes, with the positions adjusted as a native slice does. */
  slice(startIn, endIn) {
    const [start, end] = this.range(startIn, endIn);
    const buflen = end - start;
    const ret = Buffer.alloc(buflen);
    let i = 0;
    while (i < buflen) {
      const chunk = this.findChunk(start + i);
      const chunkI = start + i - chunk.start;
      const useLen = Math.min(buflen - i, chunk.length - chunkI);
      chunk.copy(ret, i, chunkI, chunkI + useLen);
      i += useLen;
    }
    return ret;
  },

  /**
   * The native subarray rejects the Proxy as `this`. A range inside one chunk returns a view of that chunk.
   * A range that crosses chunks returns a copy, so a write to it does not change this buffer.
   */
  subarray(startIn, endIn) {
    const [start, end] = this.range(startIn, endIn);
    const chunk = start < end && this.findChunk(start);
    if (chunk && end <= chunk.start + chunk.length) {
      return chunk.subarray(start - chunk.start, end - chunk.start);
    }
    return this.slice(start, end);
  },

  hexSlice(start, end) {
    return this.slice(start, end).hexSlice();
  },

  /** The native copy reads internal class details, so override it. Returns the number of bytes copied. */
  copy(target, targetStart = 0, srcStart = 0, srcEnd = this.length) {
    const end = Math.min(srcEnd, srcStart + Math.max(target.length - targetStart, 0));
    const bytes = this.slice(srcStart, end);
    target.set(bytes, targetStart);
    return bytes.length;
  },

  _keys: { then: true, lastChunk: true, chunks: true },
};

Object.keys(StreamingFunctions).forEach(key => {
  StreamingFunctions._keys[key] = true;
});

const StreamingBuffer = chunks => {
  const buf = Buffer.from('NotUsed');
  Object.assign(buf, StreamingFunctions);
  buf.addChunks(chunks);
  return new Proxy(buf, handler);
};

const asyncIteratorToBuffer = async readable => {
  if (ArrayBuffer.isView(readable)) return readable;
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(chunk);
    Stats.BufferStats.add('Read Async', `Read async buffer ${chunks.length}`, 65536);
  }
  Stats.BufferStats.reset();
  return StreamingBuffer(chunks);
};

module.exports = asyncIteratorToBuffer;
