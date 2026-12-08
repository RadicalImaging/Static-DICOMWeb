import fs from 'fs';
import os from 'os';
import path from 'path';
import byteRangeRequest from '../../lib/controllers/server/byteRangeRequest.mjs';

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
