import { writeVolumeStore } from '../lib/alternates/volumeSeries.mjs';
import { crc32c } from '../lib/alternates/zarrFormat.mjs';
import { loadJpegXL } from '../lib/alternates/jpegxlCodec.mjs';
import { loadFrameCodec } from '../lib/alternates/frameCodec.mjs';

const SIZE = [20, 18, 21]; // x, y, z: no axis is a multiple of the chunk, so every axis has an edge
const CHUNK = 8;
const EMPTY = 0xffffffffffffffffn;

const product = values => values.reduce((a, b) => a * b, 1);

/**
 * Output shape of a zarr-extensions `reshape`: an element is a list of input dimensions (their
 * product), a positive size, or -1 (inferred). Throws when the element count changes.
 */
function reshapeShape(shapeConfig, input) {
  const out = shapeConfig.map(s => (Array.isArray(s) ? product(s.map(d => input[d])) : s));
  const known = product(out.filter(v => v !== -1));
  const inferred = out.map(v => (v === -1 ? product(input) / known : v));
  if (product(inferred) !== product(input)) {
    throw new Error(`reshape ${JSON.stringify(shapeConfig)} does not fit ${input}`);
  }
  return inferred;
}

/** Synthetic volume with structure on every axis, in Zarr C order: (z, y, x) or (c, z, y, x) */
function makeVolume(ArrayType, channels, modulo) {
  const [sx, sy, sz] = SIZE;
  const data = new ArrayType(channels * sz * sy * sx);
  for (let i = 0; i < data.length; i++) {
    const x = i % sx;
    const y = Math.floor(i / sx) % sy;
    const z = Math.floor(i / (sx * sy)) % sz;
    const c = Math.floor(i / (sx * sy * sz));
    data[i] = (x * 37 + y * 101 + z * 7 + c * 50 + ((x * y) % 13)) % modulo;
  }
  return data;
}

/** Writes a store with the real writer and returns its files */
async function writeStore({ source, colour, spacing, codec, grayscale = {} }) {
  const [sx, sy, sz] = SIZE;
  const area = sx * sy;
  const frames = Array.from({ length: sz }, (_, z) => ({
    z,
    instanceUid: `1.2.3.${z}`,
    frameNumber: 1,
    position: [0, 0, z * spacing[2]],
  }));
  const files = new Map();
  await writeVolumeStore({
    geometry: {
      attributes: colour
        ? {
            columns: sx,
            rows: sy,
            bitsAllocated: 8,
            samplesPerPixel: 3,
            photometricInterpretation: 'RGB',
          }
        : {
            columns: sx,
            rows: sy,
            bitsAllocated: 16,
            bitsStored: 16,
            pixelRepresentation: 0,
            signed: false,
            samplesPerPixel: 1,
            photometricInterpretation: 'MONOCHROME2',
            ...grayscale,
          },
      colour,
      sizeZ: sz,
      voxelSpacing: spacing,
      orientation: [1, 0, 0, 0, 1, 0],
    },
    volume: { frames },
    dicom: { SeriesInstanceUID: '1.2.3' },
    chunkSize: CHUNK,
    // The plane of frame z, planar for colour: all of channel 0, then 1, then 2
    readPlane: async ({ z }) => {
      const channels = colour ? 3 : 1;
      const plane = new source.constructor(channels * area);
      for (let c = 0; c < channels; c++) {
        plane.set(source.subarray((c * sz + z) * area, (c * sz + z + 1) * area), c * area);
      }
      return plane;
    },
    codec,
    writeFile: async (relativePath, data) => files.set(relativePath, Uint8Array.from(data)),
  });
  return files;
}

/**
 * A small independent reader of one level: parses each shard index, checks its CRC32C, decodes each
 * inner chunk, undoes `transpose` and places the chunk. `reshape` changes no byte order, but its
 * configuration gives the image shape that the decoder gets.
 */
async function readLevel(files, level, decode) {
  const meta = JSON.parse(Buffer.from(files.get(`${level}/zarr.json`)).toString());
  const { shape } = meta;
  const shard = meta.chunk_grid.configuration.chunk_shape;
  const { chunk_shape: chunk, codecs } = meta.codecs[0].configuration;
  const perm = codecs.find(entry => entry.name === 'transpose')?.configuration.order;
  const types = { uint8: Uint8Array, uint16: Uint16Array, int16: Int16Array };
  const out = new types[meta.data_type](product(shape));
  const perShard = shard.map((s, i) => s / chunk[i]);
  const shardGrid = shape.map((s, i) => Math.ceil(s / shard[i]));
  const strides = shape.map((_, i) => product(shape.slice(i + 1)));
  const tShape = perm ? perm.map(axis => chunk[axis]) : chunk;
  const tStrides = tShape.map((_, i) => product(tShape.slice(i + 1)));
  const reshape = codecs.find(entry => entry.name === 'reshape').configuration.shape;
  const imageShape = reshapeShape(reshape, tShape);

  for (let s = 0; s < product(shardGrid); s++) {
    const shardIndex = shardGrid.map(
      (_, i) => Math.floor(s / product(shardGrid.slice(i + 1))) % shardGrid[i]
    );
    const bytes = files.get(`${level}/c/${shardIndex.join('/')}`);
    const count = product(perShard);
    const indexStart = bytes.length - count * 16 - 4;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(bytes.length - 4, true)).toBe(
      crc32c(bytes.subarray(indexStart, bytes.length - 4))
    );

    for (let n = 0; n < count; n++) {
      const offset = view.getBigUint64(indexStart + n * 16, true);
      const nbytes = view.getBigUint64(indexStart + n * 16 + 8, true);
      if (offset === EMPTY) {
        continue;
      }
      const inner = perShard.map(
        (_, i) => Math.floor(n / product(perShard.slice(i + 1))) % perShard[i]
      );
      const origin = inner.map((k, i) => shardIndex[i] * shard[i] + k * chunk[i]);
      const decoded = await decode(
        bytes.subarray(Number(offset), Number(offset + nbytes)),
        imageShape
      );
      for (let j = 0; j < product(chunk); j++) {
        const m = chunk.map((_, i) => Math.floor(j / product(chunk.slice(i + 1))) % chunk[i]);
        const at = m.map((v, i) => origin[i] + v);
        if (at.some((v, i) => v >= shape[i])) {
          continue;
        }
        const t = perm ? perm.reduce((sum, axis, k) => sum + m[axis] * tStrides[k], 0) : j;
        out[at.reduce((sum, v, i) => sum + v * strides[i], 0)] = decoded[t];
      }
    }
  }
  return { meta, data: out };
}

describe('volume store', () => {
  let codec;
  beforeAll(async () => {
    codec = await loadFrameCodec();
  });

  // API: the grayscale store is lossless, edge chunks included, under both packings
  it.each([
    ['z-minor', [1, 1, 1], true],
    ['plane-major', [1, 1, 3], false],
  ])('round-trips a grayscale volume with %s packing', async (_, spacing, transposed) => {
    const source = makeVolume(Uint16Array, 1, 4096);
    const files = await writeStore({ source, colour: false, spacing, codec });
    const decode = async (bytes, [rows, columns]) => {
      const raw = await codec.decodeFrameToBytes(
        bytes,
        { rows, columns, bitsAllocated: 16, samplesPerPixel: 1, signed: false },
        codec.JLS_LOSSLESS_TRANSFER_SYNTAX_UID
      );
      return new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    };

    const { meta, data } = await readLevel(files, 0, decode);

    expect(meta.shape).toEqual([21, 18, 20]);
    expect(meta.codecs[0].configuration.codecs.some(c => c.name === 'transpose')).toBe(transposed);
    expect(Array.from(data)).toEqual(Array.from(source));
    const group = JSON.parse(Buffer.from(files.get('zarr.json')).toString());
    const levels = [...files.keys()].filter(key => /^\d+\/zarr\.json$/.test(key));
    expect(group.attributes.ome.multiscales[0].datasets).toHaveLength(levels.length);
  });

  // API: signed data is int16 with true values at every level, also for BitsStored 12 (VOL-I-3)
  it('stores signed 12-bit data as int16 values at every level', async () => {
    const [sx] = SIZE;
    const values = makeVolume(Int16Array, 1, 4096).map((v, i) => (i % sx < 10 ? -1000 : v - 2048));
    // The frames hold the 12-bit pattern with no sign extension: -1000 is 3096
    const source = values.map(v => v & 0xfff);
    const grayscale = { bitsStored: 12, highBit: 11, pixelRepresentation: 1, signed: true };
    const files = await writeStore({ source, colour: false, spacing: [1, 1, 1], codec, grayscale });
    const decode = async (bytes, [rows, columns]) => {
      const raw = await codec.decodeFrameToBytes(
        bytes,
        { rows, columns, bitsAllocated: 16, samplesPerPixel: 1, signed: true },
        codec.JLS_LOSSLESS_TRANSFER_SYNTAX_UID
      );
      return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    };

    const level0 = await readLevel(files, 0, decode);
    const level1 = await readLevel(files, 1, decode);

    expect(level0.meta.data_type).toBe('int16');
    expect(level0.meta.codecs[0].configuration.codecs.at(-1).configuration).toEqual({
      near: 0,
      signed: 'twos-complement',
    });
    expect(Array.from(level0.data)).toEqual(Array.from(values));
    const [, , x1] = level1.meta.shape;
    const left = Array.from(level1.data).filter((_, i) => i % x1 < 5);
    expect(new Set(left)).toEqual(new Set([-1000]));
  });

  // API: the colour store (c, z, y, x) is lossless through JPEG XL
  it('round-trips an RGB volume', async () => {
    const source = makeVolume(Uint8Array, 3, 256);
    const files = await writeStore({ source, colour: true, spacing: [1, 1, 1], codec });
    const jxl = await loadJpegXL('decode');
    const decode = async (bytes, imageShape) => {
      expect(imageShape).toEqual([CHUNK * CHUNK, CHUNK, 3]);
      const decoder = new jxl.JpegXLDecoder();
      try {
        decoder.getEncodedBuffer(bytes.length).set(bytes);
        decoder.decode();
        return decoder.getDecodedBuffer().slice();
      } finally {
        decoder.delete();
      }
    };

    const { meta, data } = await readLevel(files, 0, decode);

    expect(meta.shape).toEqual([3, 21, 18, 20]);
    expect(meta.dimension_names).toEqual(['c', 'z', 'y', 'x']);
    expect(Array.from(data)).toEqual(Array.from(source));
  });
});
