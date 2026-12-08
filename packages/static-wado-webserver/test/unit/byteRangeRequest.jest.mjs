import fs from 'fs';
import os from 'os';
import path from 'path';
import byteRangeRequest, {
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
    const headers = {};
    const req = {
      staticWadoPath: shardPath,
      header: name => (name === 'Range' ? 'bytes=-20' : undefined),
    };
    const res = {
      setHeader: (name, value) => {
        headers[name.toLowerCase()] = value;
      },
      status: jest.fn(() => res),
      send: jest.fn(() => res),
    };
    try {
      await volumeFileRequest({ dir })(req, res, () => {});
      expect(res.status).toHaveBeenCalledWith(206);
      expect(headers['content-type']).toBe('application/octet-stream');
      expect(headers['content-range']).toBe('bytes 80-99/100');
      expect(Buffer.from(res.send.mock.calls[0][0])).toEqual(shard.subarray(80));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
