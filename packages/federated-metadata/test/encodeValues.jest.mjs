import { encodeValues, valueAt } from '../lib/index.mjs';

const decodeAll = (encoded, n) => Array.from({ length: n }, (_, i) => valueAt(encoded, i));

describe('encodeValues (FED-U-3: the values are lossless)', () => {
  const cases = {
    single: [5, 5, 5, 5],
    linearPositions: [-120.5, -121.75, -123, -124.25, -125.5],
    linearWithException: [1, 2, 3, 40, 5, 6, 7, 8, 9, 10, 11, 12],
    repeated: [0, 0, 0, 2.5, 2.5, 2.5, 5, 5, 5],
    cycle: [1, 2, 3, 1, 2, 3, 1, 2, 3],
    uids: ['1.2.840.5.1001', '1.2.840.5.1002', '1.2.840.5.1003', '1.2.840.5.1004'],
    decimalStrings: ['1.5', '1.50', '2', '2.5'],
    random: [212, 3, 99, 17, 5],
    perComponent: [
      [-180, -180, 0],
      [-180, -180, -1.25],
      [-180, -180, -2.5],
    ],
    absent: [undefined, 'A', 'A', 'A'],
    absentAndEmpty: [undefined, null, 'A', 'A', undefined, null, 'A', 'A', 'A', 'A'],
    items: [[{ CodeValue: '1' }], [{ CodeValue: '2' }], [{ CodeValue: '1' }]],
    floatNoise: [0.1, 0.2, 0.30000000000000004, 0.4],
  };

  it.each(Object.entries(cases))('gives back the original values: %s', (name, values) => {
    const encoded = encodeValues(values);
    expect(decodeAll(JSON.parse(JSON.stringify(encoded)), values.length)).toStrictEqual(values);
  });

  it('uses the compact forms for geometry and counter UIDs', () => {
    expect(encodeValues(cases.linearPositions)._linear).toEqual({
      start: -120.5,
      step: -1.25,
      precision: 2,
    });
    expect(encodeValues(cases.uids)).toEqual({
      _template: '1.2.840.5.{}',
      _linear: { start: 1001, step: 1 },
    });
    const tileColumns = Array.from({ length: 60 }, (_, k) => 1 + 256 * (k % 20));
    expect(encodeValues(tileColumns)).toEqual({ _linear: { start: 1, step: 256, period: 20 } });
    expect(encodeValues(cases.perComponent)).toEqual([
      -180,
      -180,
      { _linear: { start: 0, step: -1.25, precision: 2 } },
    ]);
  });

  it('encodes the tile positions of a WSI pyramid by level, through the instance grouping', () => {
    // Four levels in one display set: 64, 16, 4 and 1 tiles, with 8, 4, 2 and 1 tiles in a row.
    const counts = [64, 16, 4, 1];
    const tilesPerRow = [8, 4, 2, 1];
    const perTile = f =>
      counts.flatMap((count, level) => Array.from({ length: count }, (_, k) => f(level, k)));
    const instance = perTile(level => level);
    const index = { instance: JSON.parse(JSON.stringify(encodeValues(instance))) };
    const rows = perTile(level => [1000, 400, 170, 60][level]);
    const columnPositions = perTile((level, k) => 1 + 256 * (k % tilesPerRow[level]));
    const rowPositions = perTile((level, k) => 1 + 256 * Math.floor(k / tilesPerRow[level]));
    for (const values of [rows, columnPositions, rowPositions]) {
      const encoded = JSON.parse(JSON.stringify(encodeValues(values, { indexes: { instance } })));
      const decoded = values.map((_, i) => valueAt(encoded, i, index));
      expect(decoded).toStrictEqual(values);
    }
    expect(encodeValues(columnPositions, { indexes: { instance } })).toEqual({
      _by: 'instance',
      _values: [
        { _linear: { start: 1, step: 256, period: 8 } },
        { _cycle: [1, 257, 513, 769] },
        { _cycle: [1, 257] },
        1,
      ],
    });
  });

  it('gives each frame of a group that is not contiguous its rank in the group', () => {
    // Two echoes, interleaved: each echo has its own linear position.
    const echo = [0, 1, 0, 1, 0, 1, 0, 1];
    const values = [10, 50, 12, 52, 14, 54, 16, 56];
    const encoded = encodeValues(values, { indexes: { echo } });
    expect(encoded._by).toBe('echo');
    expect(values.map((_, i) => valueAt(encoded, i, { echo: encodeValues(echo) }))).toEqual(values);
  });
});
