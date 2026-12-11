import { boxAverageStep, halveSize } from './boxFilter3d.mjs';
import { packChunk } from './chunkPacking.mjs';
import { FILL_VALUE, shardChunks } from './zarrFormat.mjs';

/** Inner chunk (chunk) edge length. 64 balances off-axis bytes against request count. */
export const DEFAULT_CHUNK_SIZE = 64;

/** Coarsest level generated, as a downsample factor on the most reduced axis */
export const MAX_LEVEL_FACTOR = 32;

/**
 * How far apart two axes' sample spacings may be before the finer one is halved on its own.
 *
 * A level is a resampling of the volume, and the resolution worth having on each axis is set by
 * physical spacing rather than by voxel count. sqrt(2) is the half-octave point: beyond it one
 * more halving of the fine axis brings the spacings closer together than leaving it alone does,
 * below it the axes are near enough that halving all three keeps the aspect ratio.
 */
const ISOTROPY_TOLERANCE = Math.SQRT2;

/**
 * Voxel count at or below which a level is stored as a single chunk, as a multiple of
 * chunkSize^3.
 *
 * The point of a coarse level is that one request produces something displayable in every
 * orientation, and a level of this size is that request. Two cubes' worth rather than one so a
 * level that is cubic in physical space but not in voxels - which is exactly what the spacing
 * driven ladder produces on anisotropic data - still lands in one object instead of being split
 * into two for the sake of a shape that means nothing at this resolution.
 */
const SINGLE_CHUNK_CUBES = 2;

/**
 * Least total reduction, as the product of the per-axis factors, that a level other than d1 must
 * reach to be worth storing.
 *
 * An anisotropic ladder reaches isotropy through steps that halve only x and y, and those steps
 * divide the voxel count by 4 rather than 8. The first of them is therefore both the most
 * expensive level in the pyramid after d1 and the least useful, being only 2x coarser in-plane
 * than d1 and identical through-plane. Dropping it costs one refinement rung and roughly a
 * quarter of the base level in storage.
 *
 * 8 is the reduction a uniformly halved level already has, so on isotropic data this drops
 * nothing and the pyramid is unchanged. The test is on the factors rather than on the voxel count
 * because rounding odd axes up makes each level slightly larger than the ratio its factors imply
 * - a 301 slice volume's d2 is 1.003/8 of d1, which a voxel count comparison would drop.
 */
const MIN_STORED_REDUCTION = 8;

/**
 * One level of the pyramid.
 * @typedef {Object} ChunkLevel
 * @property {string} name - `d1`, `d2`, or `d8_8_2` when the axes reduce by different factors
 * @property {number[]} factors - [fx, fy, fz] downsample factors relative to d1
 * @property {number[]} size - [x, y, z] true extent
 * @property {number[]} chunkSize - [bx, by, bz] chunk pitch at this level
 * @property {number[]} chunks - [kx, ky, kz] chunk counts
 * @property {number[]} shardChunks - [sx, sy, sz] chunks per shard
 * @property {number[]} spacing - [sx, sy, sz] sample spacing at this level, mm
 * @property {boolean} store - False when the level exists only to feed coarser ones
 * @property {boolean[]} halve - Axes halved by the step that produced this level
 */

/**
 * Level name. A single factor while the axes agree, so isotropic pyramids keep reading `d1`,
 * `d2`, `d4`; all three once they diverge, because `d8` would then not describe the level.
 * @param {number[]} factors - [fx, fy, fz]
 * @returns {string}
 */
export function levelName(factors) {
  const [fx, fy, fz] = factors;
  return fx === fy && fy === fz ? `d${fx}` : `d${fx}_${fy}_${fz}`;
}

/**
 * Which axes the next reduction should halve.
 *
 * An axis is halved when its samples are more than half an octave closer together than the
 * coarsest axis' are - that is, when it carries resolution the volume as a whole does not. When
 * no axis qualifies the spacings are already comparable, so all three halve and the aspect ratio
 * is preserved from there down.
 *
 * On isotropic data no axis is ever more than sqrt(2) finer than another, so this always returns
 * all three and the ladder is the familiar uniform one.
 *
 * @param {number[]} spacing - [sx, sy, sz] sample spacing in mm at the current level
 * @returns {boolean[]} - [hx, hy, hz]
 */
export function halvingAxes(spacing) {
  const coarsest = Math.max(...spacing);
  const threshold = coarsest / ISOTROPY_TOLERANCE;
  const halve = spacing.map(value => value < threshold);
  return halve.some(Boolean) ? halve : [true, true, true];
}

/**
 * Chunk pitch for a level: the default cube, except that a level small enough to be worth one
 * request is given a chunk the shape of the level so that it is exactly one object.
 *
 * Clamping to the level's own extent matters for the axes that have already collapsed - a
 * 32x32x2000 level should not carry 64-wide chunks that are half padding.
 *
 * @param {number[]} dims - [x, y, z] of the level
 * @param {number} chunkSize - Default chunk edge length
 * @param {number} singleChunkVoxels - Voxel count at or below which the level is one chunk
 * @returns {number[]} - [bx, by, bz]
 */
export function levelChunkSize(dims, chunkSize, singleChunkVoxels) {
  if (dims[0] * dims[1] * dims[2] <= singleChunkVoxels) {
    return [...dims];
  }
  return dims.map(size => Math.min(chunkSize, size));
}

/** Number of chunks needed to cover `dims` at `chunkSize`. */
function chunkGridFor(dims, chunkSize) {
  return [
    Math.ceil(dims[0] / chunkSize[0]),
    Math.ceil(dims[1] / chunkSize[1]),
    Math.ceil(dims[2] / chunkSize[2]),
  ];
}

/**
 * Plans the pyramid for a volume.
 *
 * A level is generated while its own largest spatial dimension still reaches the chunk size:
 * once the whole level fits inside one chunk along every axis, a coarser level would say nothing
 * the level above did not.
 *
 * Which axes each step reduces comes from the sample spacing rather than from a single factor.
 * With isotropic spacing - or with none supplied - every step halves all three axes and the plan
 * is the uniform `d1, d2, d4, ...` pyramid. With anisotropic spacing the fine axes are brought
 * in first, so the coarse levels are physically rather than numerically cubic.
 *
 * @param {number[]} size - [x, y, z] of the full resolution volume
 * @param {Object|number} [options] - Options, or the chunk size for the legacy positional form
 * @param {number[]} [options.spacing] - [sx, sy, sz] sample spacing in mm at full resolution
 * @param {number} [options.chunkSize=64] - Default chunk edge length
 * @param {number} [options.maxFactor=32] - Coarsest downsample factor to generate
 * @param {number} [options.singleChunkVoxels] - Voxel count at or below which a level is one chunk
 * @param {number} [options.minStoredReduction=8] - Least factor product a stored level must reach
 * @param {number} [legacyMaxFactor] - maxFactor, for the legacy positional form
 * @returns {ChunkLevel[]} - Levels from d1 outwards, possibly empty
 */
export function planLevels(size, options = {}, legacyMaxFactor) {
  const opts =
    typeof options === 'number' ? { chunkSize: options, maxFactor: legacyMaxFactor } : options;
  const {
    spacing,
    chunkSize = DEFAULT_CHUNK_SIZE,
    maxFactor = MAX_LEVEL_FACTOR,
    singleChunkVoxels = SINGLE_CHUNK_CUBES * chunkSize ** 3,
    minStoredReduction = MIN_STORED_REDUCTION,
  } = opts;

  const levels = [];
  let dims = [...size];
  // Absent spacing, every axis is treated as equally sampled, which is the uniform ladder.
  let sampleSpacing = spacing ? [...spacing] : [1, 1, 1];
  let factors = [1, 1, 1];
  let halve = [false, false, false];

  while (Math.max(...dims) >= chunkSize && Math.max(...factors) <= maxFactor) {
    const pitch = levelChunkSize(dims, chunkSize, singleChunkVoxels);
    const reduction = factors[0] * factors[1] * factors[2];
    levels.push({
      name: levelName(factors),
      factors: [...factors],
      size: [...dims],
      chunkSize: pitch,
      chunks: chunkGridFor(dims, pitch),
      shardChunks: shardChunks(chunkGridFor(dims, pitch), pitch),
      spacing: [...sampleSpacing],
      // d1 is the point of the store and is always kept; beyond it, a level too close in size to
      // d1 is not paying for itself.
      store: levels.length === 0 || reduction >= minStoredReduction,
      halve: [...halve],
    });

    // An axis already at one voxel stays at one, so its factor and spacing must not double either
    const halvable = dims.map(value => value > 1);
    halve = halvingAxes(sampleSpacing).map((value, axis) => value && halvable[axis]);
    if (!halve.some(Boolean)) {
      halve = halvable;
    }
    if (!halve.some(Boolean)) {
      break;
    }
    dims = dims.map((value, axis) => (halve[axis] ? halveSize(value) : value));
    sampleSpacing = sampleSpacing.map((value, axis) => (halve[axis] ? value * 2 : value));
    factors = factors.map((value, axis) => (halve[axis] ? value * 2 : value));
  }

  return levels;
}

/**
 * Accepts x-y planes of one pyramid level, emits its shards, and feeds the level below.
 *
 * Planes arrive one at a time and are held in a slab of the level's chunk depth; when the slab
 * fills, every shard at that z index is packed, encoded and written, and the slab is reused.
 * That is what keeps a 2048 slice series from having to be resident: the peak is one slab per
 * level, and the slabs shrink by 4x or 8x per level depending on which axes that step reduces,
 * so the whole chain costs a little over one full-resolution slab.
 *
 * Planes are also reduced and handed to the next level as they go, so the pyramid is built in a
 * single pass over the source frames. How many planes one reduction consumes depends on whether
 * the next level halves z: two when it does, one when it only reduces in-plane.
 *
 * A plane holds `samples` channels one after the other (planar), so a colour plane reduces one
 * channel at a time with the grayscale filter.
 */
class LevelSink {
  /**
   * @param {Object} params - Sink parameters
   * @param {ChunkLevel} params.level - The level this sink writes
   * @param {boolean[]} params.nextHalve - Axes the step into the next level halves
   * @param {number} params.samples - Samples per pixel
   * @param {Object} params.model - PixelValueModel for the samples
   * @param {Function} params.ArrayType - Typed array constructor for the samples
   * @param {Function} params.encodeChunk - (level, ky, kx, slab) => Promise<Uint8Array>
   * @param {Function} params.writeShard - ({level, indices, chunks}) => Promise<void>
   * @param {LevelSink|null} params.next - Sink for the next coarser level
   */
  constructor({ level, nextHalve, samples, model, ArrayType, encodeChunk, writeShard, next }) {
    this.level = level;
    this.samples = samples;
    this.model = model;
    this.ArrayType = ArrayType;
    this.encodeChunk = encodeChunk;
    this.writeShard = writeShard;
    this.next = next ?? null;

    const [sizeX, sizeY] = level.size;
    this.sizeX = sizeX;
    this.sizeY = sizeY;
    this.area = sizeX * sizeY;
    this.chunkDepth = level.chunkSize[2];
    this.planeLength = this.area * samples;
    this.halveX = nextHalve?.[0] ?? true;
    this.halveY = nextHalve?.[1] ?? true;
    this.halveZ = nextHalve?.[2] ?? true;
    /** Planes one reduction consumes: a z-halving step averages a pair, an in-plane step does not */
    this.planesPerReduction = this.halveZ ? 2 : 1;
    // A level that the store does not keep only feeds the next level, so it holds one reduction
    this.slabPlanes = level.store ? this.chunkDepth : this.planesPerReduction;
    this.slab = new ArrayType(this.planeLength * this.slabPlanes);
    this.slabDepth = 0;
    this.kz = 0;
    this.chunksWritten = 0;
    /** Views into the slab awaiting their partner in a z-halving reduction */
    this.pairPlanes = [];
    /** Copy of an unpaired plane displaced by a slab flush */
    this.carry = null;

    this.destColumns = this.halveX ? halveSize(sizeX) : sizeX;
    this.destRows = this.halveY ? halveSize(sizeY) : sizeY;
    this.reduced = next ? new ArrayType(this.destColumns * this.destRows * samples) : null;
  }

  /**
   * Adds one full plane of this level.
   * @param {ArrayBufferView} plane - samples * sizeX * sizeY samples, planar
   * @returns {Promise<void>}
   */
  async addPlane(plane) {
    const offset = this.slabDepth * this.planeLength;
    this.slab.set(plane, offset);
    this.slabDepth += 1;
    this.pairPlanes.push(this.slab.subarray(offset, offset + this.planeLength));

    if (this.pairPlanes.length === this.planesPerReduction) {
      await this._reducePending();
    }
    if (this.slabDepth === this.slabPlanes) {
      await this._flushSlab();
    }
  }

  /**
   * Emits whatever is left: a partially filled slab and an unpaired plane.
   * @returns {Promise<void>}
   */
  async finish() {
    if (this.pairPlanes.length > 0) {
      await this._reducePending();
    }
    if (this.slabDepth > 0) {
      await this._flushSlab();
    }
    if (this.next) {
      await this.next.finish();
    }
  }

  /**
   * Reduces the buffered plane or pair into one plane of the next level, channel by channel.
   * @returns {Promise<void>}
   * @private
   */
  async _reducePending() {
    const planes = this.pairPlanes;
    this.pairPlanes = [];
    if (!this.next) {
      return;
    }
    const { area } = this;
    const destArea = this.destColumns * this.destRows;
    for (let s = 0; s < this.samples; s++) {
      boxAverageStep(
        {
          planes: planes.map(plane => plane.subarray(s * area, (s + 1) * area)),
          columns: this.sizeX,
          rows: this.sizeY,
          model: this.model,
          halveX: this.halveX,
          halveY: this.halveY,
        },
        {
          pixelData: this.reduced.subarray(s * destArea, (s + 1) * destArea),
          columns: this.destColumns,
          rows: this.destRows,
        }
      );
    }
    await this.next.addPlane(this.reduced);
  }

  /**
   * Encodes every chunk of the current z index and writes them as shards.
   * @returns {Promise<void>}
   * @private
   */
  async _flushSlab() {
    const { level } = this;
    const [nkx, nky, nkz] = level.chunks;
    const [skx, sky, skz] = level.shardChunks;

    if (level.store) {
      if (this.slabDepth < this.chunkDepth) {
        // The last slab of the level: the planes past the end are outside the volume
        this.slab.fill(FILL_VALUE, this.slabDepth * this.planeLength);
      }
      const slab = {
        data: this.slab,
        columns: this.sizeX,
        rows: this.sizeY,
        depth: this.slabDepth,
      };
      const iz = this.kz % skz;
      // A shard can span several slabs; its encoded chunks wait here until its last slab
      this.pendingShards ??= new Map();
      for (let sy = 0; sy < Math.ceil(nky / sky); sy++) {
        for (let sx = 0; sx < Math.ceil(nkx / skx); sx++) {
          const key = `${sy}/${sx}`;
          if (!this.pendingShards.has(key)) {
            this.pendingShards.set(key, new Array(skx * sky * skz).fill(null));
          }
          const chunks = this.pendingShards.get(key);
          for (let iy = 0; iy < sky; iy++) {
            for (let ix = 0; ix < skx; ix++) {
              const ky = sy * sky + iy;
              const kx = sx * skx + ix;
              if (ky < nky && kx < nkx) {
                chunks[(iz * sky + iy) * skx + ix] = await this.encodeChunk(level, ky, kx, slab);
                this.chunksWritten += 1;
              }
            }
          }
          if (iz === skz - 1 || this.kz === nkz - 1) {
            const sz = Math.floor(this.kz / skz);
            await this.writeShard({ level, indices: [sz, sy, sx], chunks });
            this.pendingShards.delete(key);
          }
        }
      }
    }

    if (this.pairPlanes.length === 1) {
      // The slab is about to be rewritten from offset 0, so an unpaired plane cannot stay a view
      // into it. It is paired by the very next plane, so one buffer is enough.
      this.carry ??= new this.ArrayType(this.planeLength);
      this.carry.set(this.pairPlanes[0]);
      this.pairPlanes[0] = this.carry;
    }

    this.slabDepth = 0;
    this.kz += 1;
  }
}

/**
 * Generates the pyramid of one volume and writes it as shards.
 *
 * @param {Object} params - Generation parameters
 * @param {ChunkLevel[]} params.plan - From planLevels
 * @param {Object[]} params.frames - The frames of the volume, by increasing z
 * @param {number} [params.samples=1] - Samples per pixel
 * @param {Object} params.model - PixelValueModel for the samples
 * @param {Function} params.ArrayType - Typed array constructor for the samples
 * @param {(frame: Object) => Promise<ArrayBufferView>} params.readPlane - One frame as a planar plane
 * @param {(level: ChunkLevel) => string} params.orderOf - Packing order of a level
 * @param {(level: ChunkLevel, packed: ArrayBufferView) => Promise<Uint8Array>} params.encodeChunk
 * @param {(shard: {level: ChunkLevel, indices: number[], chunks: Array<Uint8Array|null>}) => Promise<void>} params.writeShard
 * @param {(message: string) => void} [params.onProgress] - Called as each level 0 slab completes
 * @returns {Promise<number>} - Chunks written
 */
export async function generateChunkStore({
  plan,
  frames,
  samples = 1,
  model,
  ArrayType,
  readPlane,
  orderOf,
  encodeChunk,
  writeShard,
  onProgress,
}) {
  const packBuffers = new Map();
  const encodeAt = (level, ky, kx, slab) => {
    const [cx, cy, cz] = level.chunkSize;
    if (!packBuffers.has(level)) {
      packBuffers.set(level, new ArrayType(cx * cy * cz * samples));
    }
    const packed = packChunk({
      slab: slab.data,
      slabColumns: slab.columns,
      slabRows: slab.rows,
      depth: slab.depth,
      x0: kx * cx,
      y0: ky * cy,
      chunk: level.chunkSize,
      samples,
      order: orderOf(level),
      out: packBuffers.get(level),
      fill: FILL_VALUE,
    });
    return encodeChunk(level, packed);
  };

  let next = null;
  const sinks = [];
  for (let i = plan.length - 1; i >= 0; i--) {
    next = new LevelSink({
      level: plan[i],
      // How this level reduces into the next is recorded on the next level, as the step that
      // produced it.
      nextHalve: plan[i + 1]?.halve,
      samples,
      model,
      ArrayType,
      encodeChunk: encodeAt,
      writeShard,
      next,
    });
    sinks.unshift(next);
  }

  const chunkDepth = plan[0].chunkSize[2];
  for (let z = 0; z < frames.length; z++) {
    await sinks[0].addPlane(await readPlane(frames[z]));
    if (onProgress && (z + 1) % chunkDepth === 0) {
      onProgress(`level 0 z ${z + 1}/${frames.length}`);
    }
  }
  await sinks[0].finish();

  // The array metadata promises these counts, so check the sinks against the plan
  let chunksWritten = 0;
  plan.forEach((level, i) => {
    const expected = level.store ? level.chunks[0] * level.chunks[1] * level.chunks[2] : 0;
    if (sinks[i].chunksWritten !== expected) {
      throw new Error(
        `level ${level.name} wrote ${sinks[i].chunksWritten} chunks, plan says ${expected}`
      );
    }
    chunksWritten += expected;
  });
  return chunksWritten;
}
