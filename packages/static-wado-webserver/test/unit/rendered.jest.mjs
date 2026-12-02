/**
 * The rendered resources and thumbnails of the web server use the render rules of the proxy
 * (PRX-USR-4, PRX-USR-21, PRX-IMP-33 to PRX-IMP-37), with the fixtures of the proxy tests.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createVerboseLog } from '@radicalimaging/static-wado-util';
import { wrapMultipart } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import {
  jpegSize,
  renderFixtures,
  STUDY,
  SERIES,
  SOP,
} from '../../../static-wado-util/test/renderFixtures.mjs';
import createMissingThumbnail from '../../lib/controllers/server/createMissingThumbnail.mjs';

createVerboseLog(false, { quiet: true });

const seriesPath = `/studies/${STUDY}/series/${SERIES}`;

describe('rendered resources of the web server', () => {
  let root;
  let fixtures;
  const frameOf = sop => fixtures.find(f => f.metadata['00080018'].Value[0] === sop).frames[0].body;

  beforeAll(async () => {
    fixtures = await renderFixtures();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rendered-'));
    const seriesDir = path.join(root, seriesPath);
    const metadata = fixtures.map(({ metadata: item, frames }) => {
      const sop = item['00080018'].Value[0];
      frames.forEach((frame, i) => {
        const file = path.join(seriesDir, 'instances', sop, 'frames', `${i + 1}.mht`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, wrapMultipart([frame]).body);
      });
      return { ...item, '7FE00010': { vr: 'OB', BulkDataURI: `./instances/${sop}/frames` } };
    });
    fs.writeFileSync(path.join(seriesDir, 'metadata'), JSON.stringify(metadata));
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Runs the middleware for `staticWadoPath`, and resolves to the response double */
  async function request(staticWadoPath, params, query = {}) {
    const res = { headers: {}, status: jest.fn(() => res), json: jest.fn() };
    res.setHeader = (name, value) => {
      res.headers[name] = value;
    };
    res.send = jest.fn();
    res.next = jest.fn();
    const req = {
      staticWadoPath,
      params: { studyUID: STUDY, seriesUID: SERIES, ...params },
      query,
      header: () => undefined,
    };
    await createMissingThumbnail({ dir: root, createIndexOnDemand: false })(req, res, res.next);
    return res;
  }

  // API contract: PRX-IMP-33 (rule a), a stored 8-bit JPEG baseline frame that fits goes out
  // unchanged; a larger one is fitted into the viewport, and is not stored
  it('sends an 8-bit JPEG frame unchanged when it fits, and fits a larger one', async () => {
    const key = `${seriesPath}/instances/${SOP.jpeg}/frames/1/rendered`;
    const small = await request(key, { instanceUID: SOP.jpeg, frame: '1' }, { viewport: '32,32' });
    expect(jpegSize(small.send.mock.calls[0][0])).toEqual({ rows: 32, columns: 32 });
    expect(fs.existsSync(path.join(root, key))).toBe(false);
    const res = await request(key, { instanceUID: SOP.jpeg, frame: '1' });
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.send.mock.calls[0][0].equals(frameOf(SOP.jpeg))).toBe(true);
    expect(fs.readFileSync(path.join(root, key)).equals(frameOf(SOP.jpeg))).toBe(true);
  });

  // API contract: PRX-IMP-34 (rule b), a whole slide image uses its THUMBNAIL instance
  it('stores the THUMBNAIL instance image as the thumbnail of a VOLUME instance', async () => {
    const key = `${seriesPath}/instances/${SOP.volume}/thumbnail`;
    const res = await request(key, { instanceUID: SOP.volume });
    expect(res.next).toHaveBeenCalledWith();
    expect(fs.readFileSync(path.join(root, key)).equals(frameOf(SOP.thumbnail))).toBe(true);
  });

  // API contract: PRX-IMP-35 (rule c), a 12-bit frame is decoded, windowed, and encoded as JPEG
  it('renders a 12-bit frame as a JPEG', async () => {
    const res = await request(`${seriesPath}/instances/${SOP.ct}/rendered`, {
      instanceUID: SOP.ct,
    });
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.send.mock.calls[0][0].subarray(0, 2).toString('hex')).toBe('ffd8');
  });
});
