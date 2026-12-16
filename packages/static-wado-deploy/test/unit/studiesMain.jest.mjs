import studiesMain from '../../lib/studiesMain.mjs';

describe('studiesMain', () => {
  // `-d prod staging` was once two deployments
  it.each([
    [['*', 'staging'], 'staging is a deployment'],
    [['1.2', 'staging'], 'staging is a deployment'],
    [['*', '1.2'], 'all studies'],
  ])('gives an error for %j, before it stores a study', async (studies, message) => {
    const config = { deployments: [{ name: 'prod' }, { name: 'staging' }] };
    await expect(studiesMain.call(config, studies, {})).rejects.toThrow(message);
  });
});
