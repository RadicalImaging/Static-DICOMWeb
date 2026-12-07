/**
 * The rendered resources and thumbnails of the web server use the render rules of the proxy
 * (PRX-USR-4, PRX-USR-21, PRX-IMP-33 to PRX-IMP-37), with the fixtures of the proxy tests.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createVerboseLog } from '@radicalimaging/static-wado-util';
import { wrapMultipart } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { decodeFrame, JPEG_BASELINE } from '@dcmjs-org/commands/pixel';
import {
  jpegSize,
  renderFixtures,
  STUDY,
  SERIES,
  SOP,
} from '../../../static-wado-util/test/renderFixtures.mjs';
import createMissingThumbnail from '../../lib/controllers/server/createMissingThumbnail.mjs';
import { deleteStaleSummaries } from '../../lib/controllers/server/deleteStaleSummaries.mjs';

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
    const seriesRecord = (uid, modality, number) => ({
      '0020000E': { vr: 'UI', Value: [uid] },
      '00080060': { vr: 'CS', Value: [modality] },
      '00200011': { vr: 'IS', Value: [number] },
    });
    fs.writeFileSync(
      path.join(root, `/studies/${STUDY}/series/index.json`),
      JSON.stringify([seriesRecord('9.9', 'SEG', 1), seriesRecord(SERIES, 'SM', 2)])
    );
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Runs the middleware for `staticWadoPath`, and resolves to the response double */
  async function request(staticWadoPath, params, query = {}, headers = {}) {
    const res = { headers: {}, status: jest.fn(() => res), json: jest.fn() };
    res.setHeader = (name, value) => {
      res.headers[name] = value;
    };
    res.send = jest.fn();
    res.sendFile = jest.fn();
    res.next = jest.fn();
    const req = {
      staticWadoPath,
      params: { studyUID: STUDY, seriesUID: SERIES, ...params },
      originalUrl: `${staticWadoPath}?${new URLSearchParams(query)}`,
      header: name => headers[name],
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
    const tiny = await request(key, { instanceUID: SOP.jpeg, frame: '1' }, { viewport: '16,16' });
    expect(tiny.status).toHaveBeenCalledWith(400);
    // A repeated key is read as the proxy reads it: the first value, 100, is not a viewport
    const twice = [
      ['viewport', '100'],
      ['viewport', '50'],
    ];
    const repeated = await request(key, { instanceUID: SOP.jpeg, frame: '1' }, twice);
    expect(repeated.status).toHaveBeenCalledWith(400);
    // A source region needs sides of 32 or more
    const region = { viewport: '32,32,0,0,16,16' };
    const regionRes = await request(key, { instanceUID: SOP.jpeg, frame: '1' }, region);
    expect(regionRes.status).toHaveBeenCalledWith(400);
    const res = await request(key, { instanceUID: SOP.jpeg, frame: '1' });
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.send.mock.calls[0][0].equals(frameOf(SOP.jpeg))).toBe(true);
    expect(fs.readFileSync(path.join(root, `${key}.jpg`)).equals(frameOf(SOP.jpeg))).toBe(true);
  });

  // User behaviour: PRX-USR-21, a stored rendered file goes out with the type of its extension,
  // or of its signature for an older file with no extension (`mkdicomweb --rendered`)
  it('sends a stored rendered PNG as image/png, with or without the extension', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const named = `${seriesPath}/instances/1.2.3.7/rendered`;
    const older = `${seriesPath}/instances/1.2.3.8/rendered`;
    for (const file of [`${named}.png`, older]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), png);
    }
    const sent = [];
    for (const [key, instanceUID] of [
      [named, '1.2.3.7'],
      [older, '1.2.3.8'],
    ]) {
      const res = await request(key, { instanceUID });
      sent.push([res.headers['content-type'], path.basename(res.sendFile.mock.calls[0][0])]);
    }
    expect(sent).toEqual([
      ['image/png', 'rendered.png'],
      ['image/png', 'rendered'],
    ]);
  });

  // API contract: PRX-IMP-34 (rule b), a whole slide image uses its THUMBNAIL instance
  it('stores the THUMBNAIL instance image as the thumbnail of a VOLUME instance and of the study', async () => {
    const key = `${seriesPath}/instances/${SOP.volume}/thumbnail`;
    const res = await request(key, { instanceUID: SOP.volume });
    expect(res.next).toHaveBeenCalledWith();
    expect(fs.readFileSync(path.join(root, key)).equals(frameOf(SOP.thumbnail))).toBe(true);
    // The study thumbnail skips the SEG series (D12)
    const studyKey = `/studies/${STUDY}/thumbnail`;
    await request(studyKey, { seriesUID: undefined });
    expect(fs.readFileSync(path.join(root, studyKey)).equals(frameOf(SOP.thumbnail))).toBe(true);
  });

  // API contract: PRX-IMP-35 (rule c), the web server renders a 12-bit frame with cs3d, at the
  // size of the viewport, with the window of the request
  it('renders a 12-bit frame with cs3d into the viewport', async () => {
    const res = await request(
      `${seriesPath}/instances/${SOP.ct}/rendered`,
      { instanceUID: SOP.ct },
      { viewport: '48,48', window: '40,400', quality: '80' }
    );
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(jpegSize(res.send.mock.calls[0][0])).toEqual({ rows: 48, columns: 48 });
  });

  // API contract: a PDF or a video of an instance goes to renderedMap (rendered/index.*)
  it('leaves an instance rendered request for a PDF or a video to the next route', async () => {
    const key = `${seriesPath}/instances/${SOP.ct}/rendered`;
    const params = { instanceUID: SOP.ct };
    const pdf = await request(key, params, {}, { accept: 'Application/PDF' });
    const video = await request(key, params, { accept: 'video/mp4' });
    // Only the first media type counts: a JPEG first is rendered here
    const jpeg = await request(
      key,
      params,
      { viewport: '32,32' },
      { accept: 'image/jpeg, application/pdf;q=0.1' }
    );
    expect([pdf.next.mock.calls, video.next.mock.calls, jpeg.next.mock.calls]).toEqual([
      [['route']],
      [['route']],
      [],
    ]);
  });

  // API contract: PRX-IMP-35, a frame file that is not local (a partial deployment) gives 404
  it('gives 404 for a known instance whose frame file is not local', async () => {
    const file = path.join(root, seriesPath, 'instances', SOP.ct, 'frames', '1.mht');
    fs.renameSync(file, `${file}.away`);
    try {
      const key = `${seriesPath}/instances/${SOP.ct}/rendered`;
      const res = await request(key, { instanceUID: SOP.ct }, { viewport: '32,32' });
      expect(res.status).toHaveBeenCalledWith(404);
    } finally {
      fs.renameSync(`${file}.away`, file);
    }
  });

  // User behaviour: PRX-USR-21, a stored JPEG XL file goes only to a request that accepts
  // image/jxl; another request gets a JPEG
  it('sends a stored rendered.jxl only when the request accepts image/jxl', async () => {
    const key = `${seriesPath}/instances/${SOP.ct}/rendered`;
    const jxl = path.join(root, `${key}.jxl`);
    fs.writeFileSync(jxl, Buffer.from([0xff, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    try {
      const accepted = await request(key, { instanceUID: SOP.ct }, {}, { accept: 'image/jxl' });
      const other = await request(key, { instanceUID: SOP.ct }, {}, { accept: 'image/jpeg' });
      expect([
        accepted.headers['content-type'],
        path.basename(accepted.sendFile.mock.calls[0][0]),
        other.headers['content-type'],
        other.sendFile.mock.calls.length,
      ]).toEqual(['image/jxl', 'rendered.jxl', 'image/jpeg', 0]);
    } finally {
      fs.rmSync(jxl, { force: true });
      fs.rmSync(path.join(root, `${key}.jpg`), { force: true });
    }
  });

  // User behaviour: PRX-USR-21, a 6-value viewport renders the source region `sx,sy,sw,sh`
  it('renders the source region of a viewport', async () => {
    const res = await request(
      `${seriesPath}/instances/${SOP.ct}/rendered`,
      { instanceUID: SOP.ct },
      { viewport: '64,64,32,0,32,64' }
    );
    const body = res.send.mock.calls[0][0];
    expect(jpegSize(body)).toEqual({ rows: 64, columns: 32 });
    const info = { rows: 64, columns: 32, samplesPerPixel: 3, bitsAllocated: 8 };
    const pixels = await decodeFrame(body, info, JPEG_BASELINE);
    // The right half of the ramp: about 130 at the left, 255 at the right
    expect([Math.abs(pixels[0] - 130) < 12, pixels[31 * 3] > 240]).toEqual([true, true]);
  });
});

// API contract: PRX-IMP-37, an upload deletes the rendered files of the instance, and keeps the
// older rendered/ directory
describe('deleteStaleSummaries', () => {
  it('deletes the rendered files of an uploaded instance', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rendered-delete-'));
    const instance = path.join(root, seriesPath, 'instances', SOP.ct);
    const files = [
      ...['rendered', 'rendered.png', 'frames/1/rendered.jpg', 'thumbnail'].map(name =>
        path.join(instance, name)
      ),
      path.join(root, `/studies/${STUDY}/thumbnail`),
    ];
    const older = path.join(root, `${seriesPath}.2`, 'instances', SOP.jpeg, 'rendered', '1.jpg');
    for (const file of [...files, older]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    const seriesMap = new Map([
      [`${STUDY}&${SERIES}`, { sopInstanceUid: SOP.ct }],
      [`${STUDY}&${SERIES}.2`, { sopInstanceUid: SOP.jpeg }],
    ]);
    deleteStaleSummaries(root, seriesMap);
    expect(files.some(file => fs.existsSync(file))).toBe(false);
    expect(fs.existsSync(older)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
