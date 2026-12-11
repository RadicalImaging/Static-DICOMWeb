import fs from 'fs';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import byteRangeRequest, {
  resolveUnderRoot,
  volumeFileRequest,
} from '../../lib/controllers/server/byteRangeRequest.mjs';

// API contract: a range request gives 404 when the frame file is missing
describe('byteRangeRequest', () => {
  it('gives 404 for a range request of a frame that is not stored', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byte-range-'));
    const req = {
      staticWadoPath: '/studies/1.2.3/series/1.2.3.4/instances/1.2.3.4.99/frames/1',
      query: {},
      header: name => (name === 'Range' ? 'bytes=0-9' : undefined),
    };
    const res = {
      setHeader: () => {},
      status: jest.fn(() => res),
      type: jest.fn(() => res),
      send: () => res,
    };
    try {
      await byteRangeRequest({ dir })(req, res, () => {});
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.type).toHaveBeenCalledWith('text/plain');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// User experience: a Zarr reader gets the shard index (the end of a shard) with one suffix range
describe('volumeFileRequest', () => {
  it('returns the last bytes of a volume shard for a suffix range', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-range-'));
    const shardPath = '/studies/1.2.3/series/1.2.3.4/volumes/1/0/c/0/0/0';
    const shard = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
    fs.mkdirSync(path.join(dir, path.dirname(shardPath)), { recursive: true });
    fs.writeFileSync(path.join(dir, shardPath), shard);
    const req = {
      staticWadoPath: shardPath,
      header: name => (name === 'Range' ? 'bytes=-20' : undefined),
    };
    const res = mockResponse();
    try {
      await volumeFileRequest({ dir })(req, res, () => {});
      expect(res.status).toHaveBeenCalledWith(206);
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(res.headers['content-range']).toBe('bytes 80-99/100');
      expect(res.body()).toEqual(shard.subarray(80));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A response that collects the streamed body */
function mockResponse() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  res.headers = {};
  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value;
  };
  res.status = jest.fn(() => res);
  res.type = jest.fn(() => res);
  res.send = jest.fn(() => res);
  res.body = () => Buffer.concat(chunks);
  return res;
}

// API contract: a request path never reaches a file outside the DICOMweb root. Each test writes
// the file that the path names without the check, so each test fails when the check is removed.
describe('path traversal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'range-root-'));
  const dir = path.join(root, 'dicomweb');
  fs.mkdirSync(dir);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const range = name => (name === 'Range' ? 'bytes=0-' : undefined);
  const up = '..\\..\\..\\..\\..\\..\\'; // a real backslash, a separator on Windows
  const writeTarget = staticWadoPath => {
    const target = path.resolve(dir, `./${staticWadoPath}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'secret');
  };

  it.each([
    ['a .. segment', '/studies/1/series/2/volumes/../../../../../../secret.txt'],
    ['an encoded .. segment', '/studies/1/series/2/volumes/%2e%2e/%2E%2E/%2e%2e/secret.txt'],
    ['a backslash', `/studies/1/series/2/volumes/${up}secret.txt`],
    ['an encoded backslash', '/studies/1/series/2/volumes/..%5c..%5c..%5c..%5csecret.txt'],
  ])('gives 404 for a volume path with %s', async (_, staticWadoPath) => {
    writeTarget(staticWadoPath);
    const res = mockResponse();
    const next = jest.fn();
    await volumeFileRequest({ dir })({ staticWadoPath, header: range }, res, next);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(next).not.toHaveBeenCalled();
    expect(res.body().toString()).not.toContain('secret');
  });

  it('gives 404 for a frame path with a backslash', async () => {
    const staticWadoPath = `/studies/1/series/2/instances/3/frames/${up}..\\..\\secret.txt`;
    writeTarget(staticWadoPath);
    const res = mockResponse();
    await byteRangeRequest({ dir })({ staticWadoPath, query: {}, header: range }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.body().toString()).not.toContain('secret');
  });

  it('rejects an absolute path, and keeps a normal path and the root', () => {
    expect(resolveUnderRoot(dir, '/../secret.txt')).toBeNull();
    expect(resolveUnderRoot(dir, '/studies/1.2/series/3/volumes/1/zarr.json')).toBe(
      path.join(dir, 'studies/1.2/series/3/volumes/1/zarr.json')
    );
    expect(resolveUnderRoot(dir, '/')).toBe(path.resolve(dir));
  });
});

// API contract (RFC 9110): a range that the file cannot satisfy gives 416 and the file size
describe('unsatisfiable ranges', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'range-416-'));
  const file = '/studies/1/series/2/volumes/1/zarr.json';
  fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), '0123456');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each(['bytes=99999999-', 'bytes=-0', 'bytes=5-2'])('gives 416 for %s', async header => {
    const res = mockResponse();
    const req = { staticWadoPath: file, header: name => (name === 'Range' ? header : undefined) };
    await volumeFileRequest({ dir })(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(416);
    expect(res.headers['content-range']).toBe('bytes */7');
  });

  it('serves the full file for a header that does not parse', async () => {
    const res = mockResponse();
    const next = jest.fn();
    const req = {
      staticWadoPath: file,
      header: name => (name === 'Range' ? 'bytes=abc' : undefined),
    };
    await volumeFileRequest({ dir })(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
