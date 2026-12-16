import { selectDeployments } from '../../lib/commonMain.mjs';

const root = (name, more) => ({ name, rootGroup: {}, ...more });
const select = (deployments, requested, group = 'root') =>
  selectDeployments({ deployments }, group, { deployments: requested }).map(it => it.name);

describe('selectDeployments', () => {
  it('takes the named deployments, and not the default one', () => {
    const all = [root('a', { default: true }), root('b'), root('c')];
    expect(select(all, ['b', 'c'])).toEqual(['b', 'c']);
    expect(() => select(all, ['b', 'x'])).toThrow('x');
  });

  it('takes the default deployment, or the only one with the group', () => {
    expect(select([root('a'), root('b', { default: true })])).toEqual(['b']);
    expect(select([root('a'), { name: 'b', clientGroup: {} }])).toEqual(['a']);
    const config = { rootGroup: {} };
    expect(selectDeployments(config, 'root', {})).toEqual([config]);
  });

  it('gives an error when the choice is not clear', () => {
    expect(() => select([root('a'), root('b')])).toThrow('Available: a, b');
    const marked = { default: true };
    expect(() => select([root('a', marked), root('b', marked)])).toThrow('Specify -d');
    // The default deployment has no group for this command
    const clients = ['b', 'c'].map(name => ({ name, clientGroup: {} }));
    expect(() => select([root('a', marked), ...clients], undefined, 'client')).toThrow('b, c');
    expect(() => select([root('a', marked), clients[0]], undefined, 'client')).toThrow('b');
  });
});
