import { s3Store } from '../lib/stores/s3.mjs';
import { awsSecretsManager } from '../lib/secrets/awsSecretsManager.mjs';

/** A client stand-in: records each command input, and answers with `answer(input)` */
const fakeClient = answer => {
  const inputs = [];
  return {
    inputs,
    send: async command => {
      inputs.push(command.input);
      return answer(command.input);
    },
  };
};
const awsError = status =>
  Object.assign(new Error(`S3 ${status}`), { $metadata: { httpStatusCode: status } });

describe('s3Store', () => {
  // API contract: PRX-IMP-26, stored data is final
  it('writes a new object only, and keeps an existing key', async () => {
    for (const status of [412, 409]) {
      const client = fakeClient(() => {
        throw awsError(status);
      });
      await s3Store({ bucket: 'b', prefix: 'dicomweb', client }).put('studies/1/index.json', 'x');
      expect(client.inputs[0]).toMatchObject({
        Bucket: 'b',
        Key: 'dicomweb/studies/1/index.json',
        IfNoneMatch: '*',
      });
    }
    const failing = fakeClient(() => {
      throw awsError(403);
    });
    await expect(s3Store({ bucket: 'b', client: failing }).put('k', 'x')).rejects.toThrow('403');
  });
});

describe('awsSecretsManager', () => {
  // API contract: PRX-IMP-3, concurrent refreshes share one read, and a binary secret is refused
  it('shares one read between concurrent refreshes, and refuses a secret with no SecretString', async () => {
    const client = fakeClient(() => ({ SecretString: 'token' }));
    const secrets = awsSecretsManager({ secretId: 's', client });
    const tokens = await Promise.all(
      Array.from({ length: 5 }, () => secrets.getToken({ refresh: true }))
    );
    expect(tokens).toEqual(Array(5).fill('token'));
    expect(client.inputs.length).toBe(1);

    const binary = awsSecretsManager({
      secretId: 'b',
      client: fakeClient(() => ({ SecretBinary: new Uint8Array(1) })),
    });
    await expect(binary.getToken()).rejects.toThrow('no SecretString');
  });
});
