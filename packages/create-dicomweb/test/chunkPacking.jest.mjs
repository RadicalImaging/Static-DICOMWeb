import { halvingAxes, levelName, planLevels } from '../lib/alternates/chunkStore.mjs';

// API: the shard rule of the implementation document (VOL-I-5), with its worked example
describe('shard shape', () => {
  it('gives 55 files for a 2464 x 512 x 512 near-isotropic CT', () => {
    const levels = planLevels([512, 512, 2464], { spacing: [1, 1, 1] });
    const shards = levels.map(level =>
      level.chunks.reduce((n, count, axis) => n * Math.ceil(count / level.shardChunks[axis]), 1)
    );

    expect(levels.map(level => level.shardChunks)).toEqual([
      [8, 8, 1],
      [4, 4, 4],
      [2, 2, 10],
      [1, 1, 5],
      [1, 1, 1],
      [1, 1, 1],
    ]);
    expect(shards).toEqual([39, 5, 1, 1, 1, 1]);
    expect(shards.reduce((a, b) => a + b) + levels.length + 1).toBe(55);
  });
});

describe('halvingAxes', () => {
  it('halves all three axes when the spacing is isotropic', () => {
    expect(halvingAxes([1, 1, 1])).toEqual([true, true, true]);
    expect(halvingAxes([0.7, 0.7, 0.8])).toEqual([true, true, true]);
  });

  it('halves only the fine axes while an axis is more than half an octave coarser', () => {
    // 0.98mm in-plane against 5mm slices: reducing z as hard as x and y would leave a coarse
    // level with too few slices to reform, so z is left alone until the others catch up
    expect(halvingAxes([0.9765625, 0.9765625, 5])).toEqual([true, true, false]);
    expect(halvingAxes([3.90625, 3.90625, 5])).toEqual([true, true, true]);
  });

  it('halves a fine z on its own when the slices are thinner than the pixels', () => {
    expect(halvingAxes([2, 2, 0.5])).toEqual([false, false, true]);
  });
});

describe('levelName', () => {
  it('keeps the single factor form while the axes agree', () => {
    expect(levelName([1, 1, 1])).toBe('d1');
    expect(levelName([8, 8, 8])).toBe('d8');
  });

  it('names all three factors once they diverge, since d8 would not describe the level', () => {
    expect(levelName([8, 8, 2])).toBe('d8_8_2');
    expect(levelName([4, 4, 1])).toBe('d4_4_1');
  });
});

describe('planLevels', () => {
  it('halves every spatial axis and stops below the chunk size', () => {
    const levels = planLevels([512, 512, 2048], 64);

    expect(levels.map(level => level.name)).toEqual(['d1', 'd2', 'd4', 'd8', 'd16', 'd32']);
    expect(levels[0].size).toEqual([512, 512, 2048]);
    expect(levels[0].chunks).toEqual([8, 8, 32]);
    expect(levels[5].size).toEqual([16, 16, 64]);
    expect(levels[5].chunks).toEqual([1, 1, 1]);
  });

  it('stores every level of a uniform pyramid, since none is oversized relative to d1', () => {
    // A uniformly halved level is exactly 1/8 of the one above, which is the storage limit, so
    // consulting the spacing must not silently drop levels on isotropic data
    const levels = planLevels([512, 512, 2048], { chunkSize: 64, spacing: [0.7, 0.7, 0.7] });

    expect(levels.map(level => level.name)).toEqual(['d1', 'd2', 'd4', 'd8', 'd16', 'd32']);
    expect(levels.every(level => level.store)).toBe(true);
  });

  it('rounds odd axes up so the edge slice is not dropped', () => {
    const levels = planLevels([128, 128, 301], 64);

    expect(levels.map(level => level.name)).toEqual(['d1', 'd2', 'd4']);
    expect(levels[1].size).toEqual([64, 64, 151]);
    expect(levels[2].size).toEqual([32, 32, 76]);
    // 32x32x76 is 78k voxels, inside the single-chunk budget, so it is one object rather than the
    // two a 64-cube pitch would have split it into
    expect(levels[2].chunkSize).toEqual([32, 32, 76]);
    expect(levels[2].chunks).toEqual([1, 1, 1]);
  });

  it('stops the factor of an axis once that axis is one voxel', () => {
    const levels = planLevels([2048, 2048, 16], 64);
    const d32 = levels.at(-1);

    expect(levels.map(level => level.size[2])).toEqual([16, 8, 4, 2, 1, 1]);
    expect(d32.factors).toEqual([32, 32, 16]);
    expect(d32.spacing[2]).toBe(16);
  });

  it('plans nothing for a volume smaller than one chunk on every axis', () => {
    expect(planLevels([32, 32, 20], 64)).toEqual([]);
  });

  describe('anisotropic spacing', () => {
    // The Juno CT: 512x512x174 at 0.9765625mm in-plane, 5mm slices, so 5.1:1 anisotropic
    const juno = () =>
      planLevels([512, 512, 174], { chunkSize: 64, spacing: [0.9765625, 0.9765625, 5] });

    it('brings the fine axes in first, so coarse levels are physically cubic', () => {
      expect(juno().map(level => level.name)).toEqual(['d1', 'd2_2_1', 'd4_4_1', 'd8_8_2']);
      expect(juno().map(level => level.size)).toEqual([
        [512, 512, 174],
        [256, 256, 174],
        [128, 128, 174],
        [64, 64, 87],
      ]);
    });

    it('makes the coarsest level a single object shaped like the level', () => {
      const coarsest = juno().at(-1);

      expect(coarsest.size).toEqual([64, 64, 87]);
      expect(coarsest.chunkSize).toEqual([64, 64, 87]);
      expect(coarsest.chunks).toEqual([1, 1, 1]);
    });

    it('drops the first in-plane-only level, which costs a quarter of d1 for one rung', () => {
      const levels = juno();
      const stored = levels.filter(level => level.store).map(level => level.name);

      expect(stored).toEqual(['d1', 'd4_4_1', 'd8_8_2']);
      // d2_2_1 keeps all 174 slices at 256x256, so it is 1/4 of d1 rather than 1/8
      expect(levels[1].store).toBe(false);
    });

    it('reduces through-plane only once the in-plane spacing has caught up', () => {
      const levels = juno();

      // d2_2_1 and d4_4_1 keep every slice; the step into d8_8_2 halves all three
      expect(levels[1].halve).toEqual([true, true, false]);
      expect(levels[2].halve).toEqual([true, true, false]);
      expect(levels[3].halve).toEqual([true, true, true]);
    });
  });
});
