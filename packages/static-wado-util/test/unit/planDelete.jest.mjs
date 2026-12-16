import { planDelete } from '../../lib/planDelete.mjs';

const full = { 1.1: ['1.1.1', '1.1.2'], 1.2: ['1.2.1'] };
const plan = (selection, tree = full) =>
  planDelete('1', selection, {
    listSeries: async () => Object.keys(tree),
    listInstances: async uid => tree[uid],
    hasStudy: async () => true,
  });

describe('planDelete', () => {
  it('deletes a series that becomes empty, and a study only when the caller asks for it', async () => {
    expect(await plan({ instance: ['1.2.1'] })).toMatchObject({
      study: false,
      emptyStudy: false,
      series: ['1.2'],
    });
    for (const all of [{ series: ['1.1', '1.2'] }, { instance: ['1.1.1', '1.1.2', '1.2.1'] }]) {
      expect(await plan(all)).toMatchObject({ study: false, emptyStudy: true });
      expect(await plan({ ...all, deleteEmptyStudy: true })).toMatchObject({
        study: true,
        emptyStudy: false,
      });
    }
  });

  it('keeps a study with no series when the caller names an unknown series', async () => {
    expect(await plan({ series: ['1.9'] }, {})).toEqual({
      study: false,
      emptyStudy: true,
      series: [],
      instances: new Map(),
      missing: ['1.9'],
    });
  });

  it('finds a study with no series for allSeries', async () => {
    expect(await plan({ allSeries: true }, {})).toMatchObject({ study: true, missing: [] });
  });

  it('never selects a series name that is not a UID', async () => {
    const tree = { ...full, '..': [], notes: ['1.1.1'] };
    const result = await plan({ instance: ['1.1.1', '1.1.2'] }, tree);
    expect(result).toMatchObject({ study: false, emptyStudy: false, series: ['1.1'] });
  });

  it('deletes a searched series with no instance, and keeps one that it cannot read', async () => {
    const tree = { ...full, 1.3: [], 1.4: undefined };
    expect((await plan({ instance: ['1.9.9'] }, tree)).series).toEqual(['1.3']);
    expect((await plan({ series: ['1.1'], instance: ['1.9.9'] }, tree)).series).toEqual([]);
  });

  it('keeps the series of --series when --instance is given', async () => {
    const result = await plan({ series: ['1.1'], instance: ['1.1.1', '1.2.1'] });
    expect(result.series).toEqual([]);
    expect([...result.instances]).toEqual([['1.1', { deleted: ['1.1.1'], remaining: ['1.1.2'] }]]);
    expect(result.missing).toEqual(['1.2.1']);
  });

  it('rejects an empty or ambiguous selection, and a UID that is a path', async () => {
    for (const selection of [
      {},
      { allSeries: true, series: ['1.1'] },
      { allSeries: true, instance: ['1.1.1'] },
      { series: ['..'] },
      { series: ['1.1/instances'] },
      { instance: [''] },
    ]) {
      await expect(plan(selection)).rejects.toThrow();
    }
    // The storage key of this name is the key of all the studies
    await expect(planDelete('index.json', { allSeries: true }, {})).rejects.toThrow('Invalid UID');
  });
});
