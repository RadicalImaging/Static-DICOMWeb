import { jest } from '@jest/globals';
import { Writable } from 'node:stream';

let mockResponse;
jest.mock('../lib/handle.mjs', () => ({ handle: async () => mockResponse }));

/**
 * A stand-in of the Lambda runtime: like the runtime, it sends the prelude (status and headers)
 * only on the first write, and a stream that ends with no write gives a `200` with no headers.
 */
globalThis.awslambda = {
  streamifyResponse: fn => fn,
  HttpResponseStream: {
    from: (target, prelude) => {
      let sent = false;
      return new Writable({
        write(chunk, encoding, callback) {
          if (!sent) {
            Object.assign(target, prelude);
            sent = true;
          }
          target.body += chunk;
          callback();
        },
      });
    },
  },
};

const event = {
  rawPath: '/dicomweb/studies/1/series/2/metadata',
  rawQueryString: '',
  headers: { host: 'example.com' },
  requestContext: { http: { method: 'GET' } },
};

describe('awsFunctionUrl handler', () => {
  // User experience: PRX-IMP-25, an error or an empty result keeps its status and Cache-Control (#171)
  it.each([404, 204])('sends the status and headers of a %i with no body', async status => {
    const { handler } = await import('../lib/entries/awsFunctionUrl.mjs');
    mockResponse = new Response(null, { status, headers: { 'cache-control': 'max-age=10' } });
    const target = { statusCode: 200, body: '' };
    await handler(event, target);
    expect(target).toMatchObject({
      statusCode: status,
      headers: { 'cache-control': 'max-age=10' },
    });
  });

  // API contract: a HEAD answer has the status and headers, and no body
  it('sends no body for a HEAD request', async () => {
    const { handler } = await import('../lib/entries/awsFunctionUrl.mjs');
    mockResponse = new Response('{"status":404}', { status: 404 });
    const target = { statusCode: 200, body: '' };
    await handler({ ...event, requestContext: { http: { method: 'HEAD' } } }, target);
    expect(target).toMatchObject({ statusCode: 404, body: '' });
  });
});
