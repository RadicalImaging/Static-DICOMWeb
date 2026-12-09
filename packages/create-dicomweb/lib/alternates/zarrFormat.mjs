/**
 * Zarr v3 and OME-Zarr 0.5 metadata, and the Zarr v3 `sharding_indexed` binary shard format, for
 * the volume store. See docs/implementation/volume-store.md for the layout.
 */

/** Value of the voxels outside the volume in an edge chunk, and of an absent chunk */
export const FILL_VALUE = 0;

/** Voxels in one shard at most (64 x 512 x 512). Colour counts voxels, not samples. */
export const SHARD_VOXEL_BUDGET = 64 * 512 * 512;

/** Index entry of an inner chunk that the shard does not hold (2^64 - 1) */
const EMPTY_ENTRY = 0xffffffffffffffffn;

/** JPEG XL encoder effort that the colour store uses (libjxl scale 1..10) */
export const JPEGXL_EFFORT = 7;

/**
 * Shard shape of a level, in inner chunks. The shard covers the y-x plane first, as square as
 * the budget allows, then z with the rest of the budget, clamped to the level. A level that fits
 * in the budget is one shard.
 * @param {number[]} grid - Inner chunks of the level [x, y, z]
 * @param {number[]} chunk - Inner chunk shape [x, y, z]
 * @param {number} [budget=SHARD_VOXEL_BUDGET] - Voxels per shard at most
 * @returns {number[]} - Inner chunks per shard [x, y, z]
 */
export function shardChunks(grid, chunk, budget = SHARD_VOXEL_BUDGET) {
  const limit = Math.max(1, Math.floor(budget / (chunk[0] * chunk[1] * chunk[2])));
  let [ax, ay] = [1, 1];
  for (;;) {
    const growX = ax < grid[0] && (ax <= ay || ay >= grid[1]);
    if (growX && (ax + 1) * ay <= limit) {
      ax += 1;
    } else if (ay < grid[1] && ax * (ay + 1) <= limit) {
      ay += 1;
    } else {
      break;
    }
  }
  return [ax, ay, Math.min(grid[2], Math.max(1, Math.floor(limit / (ax * ay))))];
}

let crcTable;

/**
 * CRC32C (Castagnoli, reflected polynomial 0x82F63B78), as the Zarr v3 `crc32c` codec uses.
 * @param {Uint8Array} bytes - Data
 * @returns {number} - Unsigned 32 bit checksum
 */
export function crc32c(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds one shard: the inner chunk codestreams, then the index of (offset, nbytes) little endian
 * uint64 pairs in C order of the inner chunk grid, then the CRC32C of the index (little endian).
 * @param {Array<Uint8Array|null>} chunks - One entry per inner chunk in C order; null = absent
 * @returns {Uint8Array}
 */
export function encodeShard(chunks) {
  const dataLength = chunks.reduce((sum, chunk) => sum + (chunk ? chunk.length : 0), 0);
  const indexLength = chunks.length * 16;
  const shard = new Uint8Array(dataLength + indexLength + 4);
  const index = new DataView(shard.buffer, dataLength, indexLength + 4);
  let offset = 0;
  chunks.forEach((chunk, i) => {
    if (!chunk) {
      index.setBigUint64(i * 16, EMPTY_ENTRY, true);
      index.setBigUint64(i * 16 + 8, EMPTY_ENTRY, true);
      return;
    }
    shard.set(chunk, offset);
    index.setBigUint64(i * 16, BigInt(offset), true);
    index.setBigUint64(i * 16 + 8, BigInt(chunk.length), true);
    offset += chunk.length;
  });
  index.setUint32(indexLength, crc32c(shard.subarray(dataLength, dataLength + indexLength)), true);
  return shard;
}

/**
 * Inner codec chain of a grayscale chunk (z, y, x): the packing, then lossless JPEG-LS.
 * `z-minor` puts row y*Z+z of the 2D image, `plane-major` puts row z*Y+y.
 * JPEG-LS has no signed samples, so signed data goes into the codestream as its two's complement
 * bits, and `signed: 'twos-complement'` tells the decoder to read them back as signed.
 * @param {string} order - 'z-minor' or 'plane-major'
 * @param {boolean} [signed] - The array data type is signed (`int8`, `int16`)
 * @returns {Object[]}
 */
export function grayscaleCodecs(order, signed = false) {
  return [
    ...(order === 'z-minor' ? [{ name: 'transpose', configuration: { order: [1, 0, 2] } }] : []),
    { name: 'reshape', configuration: { shape: [[0, 1], [2]] } },
    {
      name: 'jpegls',
      configuration: signed ? { near: 0, signed: 'twos-complement' } : { near: 0 },
    },
  ];
}

/**
 * Inner codec chain of a colour chunk (c, z, y, x): channels last, planes stacked (plane-major),
 * then lossless JPEG XL. The configuration is the closed set of zarr-extensions PR #70.
 * @returns {Object[]}
 */
export function colourCodecs() {
  return [
    { name: 'transpose', configuration: { order: [1, 2, 3, 0] } },
    { name: 'reshape', configuration: { shape: [[0, 1], [2], [3]] } },
    {
      name: 'jpegxl',
      configuration: {
        lossless: true,
        distance: 0,
        effort: JPEGXL_EFFORT,
        decodingspeed: 0,
        photometric: 'rgb',
        primaries: 'srgb',
        transfer: 'srgb',
        bitspersample: 8,
        usecontainer: false,
      },
    },
  ];
}

/**
 * Array metadata (`{level}/zarr.json`) of one level.
 * @param {Object} params
 * @param {number[]} params.shape - Array shape, (z, y, x) or (c, z, y, x)
 * @param {string} params.dataType - 'uint8', 'uint16', 'int8' or 'int16'
 * @param {number[]} params.shardShape - Outer chunk (shard) shape
 * @param {number[]} params.chunkShape - Inner chunk shape
 * @param {Object[]} params.codecs - Inner codec chain
 * @returns {Object}
 */
export function arrayMetadata({ shape, dataType, shardShape, chunkShape, codecs }) {
  return {
    zarr_format: 3,
    node_type: 'array',
    shape,
    data_type: dataType,
    chunk_grid: { name: 'regular', configuration: { chunk_shape: shardShape } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    fill_value: FILL_VALUE,
    codecs: [
      {
        name: 'sharding_indexed',
        configuration: {
          chunk_shape: chunkShape,
          codecs,
          index_codecs: [
            { name: 'bytes', configuration: { endian: 'little' } },
            { name: 'crc32c' },
          ],
          index_location: 'end',
        },
      },
    ],
    dimension_names: shape.length === 4 ? ['c', 'z', 'y', 'x'] : ['z', 'y', 'x'],
    attributes: {},
  };
}

/**
 * Group metadata (`zarr.json` at the volume root): OME-Zarr 0.5 multiscales, plus the DICOM block.
 *
 * Coordinates are in mm from the centre of voxel 0 of level 0. A box average of factor f puts the
 * centre of coarse voxel 0 at (f - 1) / 2 fine voxels, which is the translation of the level.
 *
 * @param {Object} params
 * @param {number[]} params.spacing - [sx, sy, sz] of level 0 in mm
 * @param {Object[]} params.levels - Stored levels, each with factors [fx, fy, fz]
 * @param {boolean} params.colour - Adds the channel axis first
 * @param {Object} params.dicom - The `attributes.dicom` block
 * @returns {Object}
 */
export function groupMetadata({ spacing, levels, colour, dicom }) {
  const [sx, sy, sz] = spacing;
  const space = name => ({ name, type: 'space', unit: 'millimeter' });
  const axes = [space('z'), space('y'), space('x')];
  const datasets = levels.map(({ factors: [fx, fy, fz] }, index) => {
    const scale = [sz * fz, sy * fy, sx * fx];
    const translation = [((fz - 1) / 2) * sz, ((fy - 1) / 2) * sy, ((fx - 1) / 2) * sx];
    return {
      path: String(index),
      coordinateTransformations: [
        { type: 'scale', scale: colour ? [1, ...scale] : scale },
        { type: 'translation', translation: colour ? [0, ...translation] : translation },
      ],
    };
  });
  return {
    zarr_format: 3,
    node_type: 'group',
    attributes: {
      ome: {
        version: '0.5',
        multiscales: [
          {
            name: dicom.SeriesInstanceUID,
            axes: colour ? [{ name: 'c', type: 'channel' }, ...axes] : axes,
            datasets,
            type: 'mean',
          },
        ],
      },
      dicom,
    },
  };
}

/**
 * Key of one shard under the volume root: `{level}/c/{z}/{y}/{x}`, with the channel index 0
 * before z for colour.
 * @param {number} level - Dataset index
 * @param {number[]} indices - Shard grid index [z, y, x]
 * @param {boolean} colour - The array has a leading channel axis
 * @returns {string}
 */
export function shardKey(level, [z, y, x], colour) {
  return `${level}/c/${colour ? '0/' : ''}${z}/${y}/${x}`;
}
