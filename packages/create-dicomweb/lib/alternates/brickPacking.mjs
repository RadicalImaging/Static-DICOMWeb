/**
 * Rows are `y * chunkZ + z`, so a row's above neighbour is (x, y, z-1). This puts the
 * through-plane axis on the vertical direction of the JPEG-LS MED predictor. Zarr chain:
 * `transpose [1,0,2]`, then `reshape [[0,1],[2]]`.
 */
export const BRICK_ORDER_Z_MINOR = 'z-minor';

/**
 * Rows are `z * chunkY + y`, so the above neighbour is (x, y-1, z). Better for thick slices.
 * Zarr chain: `reshape [[0,1],[2]]`.
 */
export const BRICK_ORDER_PLANE_MAJOR = 'plane-major';

/**
 * Row index of (y, z) in the packed 2D image of a chunk.
 * @param {string} order - BRICK_ORDER_Z_MINOR or BRICK_ORDER_PLANE_MAJOR
 * @param {number} y - Y within the chunk
 * @param {number} z - Z within the chunk
 * @param {number[]} chunk - Chunk shape [x, y, z]
 * @returns {number}
 */
export function brickRowIndex(order, y, z, chunk) {
  return order === BRICK_ORDER_PLANE_MAJOR ? z * chunk[1] + y : y * chunk[2] + z;
}

/**
 * Packs one chunk out of a z-slab into the 2D image that the codec encodes: `chunk[0]` columns,
 * `chunk[1] * chunk[2]` rows, and `samples` interleaved samples per pixel.
 *
 * The slab holds planar planes (all samples of channel 0, then channel 1, ...). The part of the
 * chunk outside the level (an edge chunk) is `fill`, because Zarr stores every chunk at its full
 * shape.
 *
 * @param {Object} params
 * @param {ArrayBufferView} params.slab - `depth` planes of samples * slabColumns * slabRows
 * @param {number} params.slabColumns - The level's x size
 * @param {number} params.slabRows - The level's y size
 * @param {number} params.depth - Planes present in the slab
 * @param {number} params.x0 - Chunk origin along x
 * @param {number} params.y0 - Chunk origin along y
 * @param {number[]} params.chunk - Chunk shape [x, y, z]
 * @param {number} [params.samples=1] - Samples per pixel
 * @param {string} params.order - Row ordering
 * @param {ArrayBufferView} params.out - Destination, chunk volume * samples
 * @param {number} [params.fill=0] - Value of the voxels outside the level
 * @returns {ArrayBufferView} - params.out
 */
export function packChunk({
  slab,
  slabColumns,
  slabRows,
  depth,
  x0,
  y0,
  chunk,
  samples = 1,
  order,
  out,
  fill = 0,
}) {
  const [cx, cy, cz] = chunk;
  const ex = Math.min(cx, slabColumns - x0);
  const ey = Math.min(cy, slabRows - y0);
  const ez = Math.min(cz, depth);
  if (ex < cx || ey < cy || ez < cz) {
    out.fill(fill);
  }
  const area = slabColumns * slabRows;

  for (let z = 0; z < ez; z++) {
    const planeOff = z * area * samples;
    for (let y = 0; y < ey; y++) {
      const srcOff = planeOff + (y0 + y) * slabColumns + x0;
      const destOff = brickRowIndex(order, y, z, chunk) * cx * samples;
      if (samples === 1) {
        out.set(slab.subarray(srcOff, srcOff + ex), destOff);
        continue;
      }
      for (let s = 0; s < samples; s++) {
        const channelOff = srcOff + s * area;
        for (let x = 0; x < ex; x++) {
          out[destOff + x * samples + s] = slab[channelOff + x];
        }
      }
    }
  }
  return out;
}
