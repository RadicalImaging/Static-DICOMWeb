import { planDelete } from '../../lib/planDelete.mjs';

const tree = { 1.1: ['1.1.1', '1.1.2'], 1.2: ['1.2.1'] };
const plan = selection =>
  planDelete('1', selection, {
    listSeries: async () => Object.keys(tree),
    listInstances: async uid => tree[uid],
    hasStudy: async () => true,
  });

describe('planDelete', () => {
  it('deletes a level that becomes empty', async () => {
    expect(await plan({ series: ['1.1', '1.2'] })).toMatchObject({ study: true });
    expect(await plan({ instance: ['1.2.1'] })).toMatchObject({ study: false, series: ['1.2'] });
    expect(await plan({ instance: ['1.1.1', '1.1.2', '1.2.1'] })).toMatchObject({ study: true });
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
