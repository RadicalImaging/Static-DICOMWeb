/** Runs one command line through a new commander program, and gives the arguments of the action */
async function run(argv, config = {}) {
  jest.resetModules();
  const { configureCommands, program } = require('../../lib/program/index.js');
  program.exitOverride().configureOutput({ writeErr: () => {} });
  const main = jest.fn();
  const original = process.argv;
  process.argv = ['node', 'tool', ...argv];
  try {
    await configureCommands({
      options: [
        { key: '-d, --deployments <name>', repeat: true },
        {
          key: '-r, --recompress <type>',
          repeat: true,
          defaultValue: ['a', 'b'],
          choices: ['a', 'b', 'c'],
        },
      ],
      programs: [
        { command: 'studies <studyUIDs...>', helpDescription: 'studies', main, isDefault: true },
        { command: 'client', helpDescription: 'client', main },
      ],
      ...config,
    });
  } finally {
    process.argv = original;
  }
  return main.mock.calls[0];
}

describe('options with repeat', () => {
  it('take one value, and leave the next argument to the command', async () => {
    const [studies, options] = await run(['studies', 'A', '-d', 'prod', 'B', '-d', 'test']);
    expect(studies).toEqual(['A', 'B']);
    expect(options.deployments).toEqual(['prod', 'test']);
  });

  it('replace the default, and check the choices', async () => {
    expect((await run(['studies', 'A']))[1].recompress).toEqual(['a', 'b']);
    const [, options] = await run(['studies', '-r', 'c', '-r', 'a', 'A']);
    expect(options.recompress).toEqual(['c', 'a']);
    await expect(run(['studies', 'A', '-r', 'x'])).rejects.toThrow('Allowed choices');
  });

  it('give an error for an excess argument with rejectExcessArguments', async () => {
    await expect(run(['client', '-d', 'a', 'b'], { rejectExcessArguments: true })).rejects.toThrow(
      'too many arguments'
    );
  });
});
