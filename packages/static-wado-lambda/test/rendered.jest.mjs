import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { wrapMultipart } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { decodeFrame, JPEG_BASELINE } from '@dcmjs-org/commands/pixel';
import {
  jpegSize,
  renderFixtures,
  STUDY,
  SERIES,
  SOP,
} from '../../static-wado-util/test/renderFixtures.mjs';
import { createContext } from '../lib/context.mjs';
import { directoryStore } from '../lib/stores/directory.mjs';
import { createLocalServer } from '../lib/localServer.mjs';
import { listen } from './listen.mjs';

const seriesDir = `studies/${STUDY}/series/${SERIES}`;
const instanceDir = sop => `${seriesDir}/instances/${sop}`;
const value = (vr, v) => ({ vr, Value: [v] });
const inline = bytes => ({ vr: 'OW', InlineBinary: Buffer.from(bytes).toString('base64') });
const PALETTE = '1.2.3.9.5';
/** A PALETTE COLOR instance whose red palette data is upstream bulkdata */
const PALETTE_BULK = '1.2.3.9.6';
/** A series that holds only PALETTE_BULK, for the series-relative BulkDataURI of a thumbnail */
const PALETTE_SERIES = '1.2.3.9.7';
const paletteSeriesDir = `studies/${STUDY}/series/${PALETTE_SERIES}`;
/** A study whose first series has a frame that does not decode, and whose second series is good */
const FAIL_STUDY = '1.2.3.8';
const failSeriesDir = n => `studies/${FAIL_STUDY}/series/1.2.3.8.${n}`;
const JPEG_LS = '1.2.840.10008.1.2.4.80';
const bytes = async response => Buffer.from(await response.arrayBuffer());

// The rendered resources and thumbnails, rendered by the proxy (PRX-USR-4, PRX-USR-21)
describe('rendered resources', () => {
  let fixtures;
  let requests;
  let upstream;
  let server;
  let store;
  let dir;
  let proxyUrl;
  const frameOf = (sop, n = 1) =>
    fixtures.find(f => f.metadata['00080018'].Value[0] === sop).frames[n - 1];

  beforeAll(async () => {
    fixtures = await renderFixtures();
    const json = {
      [`/${seriesDir}/metadata`]: fixtures.map(f => f.metadata),
      [`/studies/${STUDY}/series`]: [
        {
          '00200011': value('IS', 1),
          '00080060': value('CS', 'SEG'),
          '0020000E': value('UI', '9.9'),
        },
        {
          '00200011': value('IS', 2),
          '00080060': value('CS', 'SM'),
          '0020000E': value('UI', SERIES),
        },
      ],
    };
    const frames = {};
    // A PALETTE COLOR instance (the CT samples), only as instance metadata: a dark red
    // palette of 16-bit little endian entries 0x8000
    const ct = fixtures.find(f => f.metadata['00080018'].Value[0] === SOP.ct);
    // The descriptor as dcmjs keeps a `US|SS` value: InlineBinary
    const descriptor = inline(new Uint8Array(new Uint16Array([256, 0, 16]).buffer));
    const palette = {
      metadata: {
        ...ct.metadata,
        '00080018': value('UI', PALETTE),
        '00280004': value('CS', 'PALETTE COLOR'),
        '00281101': descriptor,
        '00281102': descriptor,
        '00281103': descriptor,
        '00281201': inline(Uint8Array.from({ length: 512 }, (_, i) => (i % 2 ? 0x80 : 0))),
        '00281202': inline(new Uint8Array(512)),
        '00281203': inline(new Uint8Array(512)),
      },
      frames: ct.frames,
    };
    const redPath = `/${instanceDir(PALETTE_BULK)}/bulkdata/00281201`;
    const red = { vr: 'OW' };
    const paletteBulk = {
      metadata: { ...palette.metadata, '00080018': value('UI', PALETTE_BULK), '00281201': red },
      frames: ct.frames,
    };
    frames[redPath] = {
      body: Buffer.from(palette.metadata['00281201'].InlineBinary, 'base64'),
      contentType: 'application/octet-stream',
    };
    const seriesRedPath = `/${paletteSeriesDir}/instances/${PALETTE_BULK}/bulkdata/00281201`;
    const seriesRed = { vr: 'OW' };
    frames[seriesRedPath] = frames[redPath];
    json[`/${paletteSeriesDir}/metadata`] = [
      { ...paletteBulk.metadata, '0020000E': value('UI', PALETTE_SERIES), '00281201': seriesRed },
    ];
    json[`/${paletteSeriesDir}/instances/${PALETTE_BULK}/metadata`] =
      json[`/${paletteSeriesDir}/metadata`];
    ct.frames.forEach((frame, i) => {
      frames[`/${paletteSeriesDir}/instances/${PALETTE_BULK}/frames/${i + 1}`] = frame;
    });
    // FAIL_STUDY: series 1 holds JPEG-LS bytes that do not decode, series 2 the CT frame
    json[`/studies/${FAIL_STUDY}/series`] = [1, 2].map(n => ({
      '00200011': value('IS', n),
      '00080060': value('CS', 'CT'),
      '0020000E': value('UI', `1.2.3.8.${n}`),
    }));
    for (const n of [1, 2]) {
      const sop = `1.2.3.8.${n}.1`;
      const broken = n === 1;
      json[`/${failSeriesDir(n)}/metadata`] = [
        {
          ...ct.metadata,
          '0020000D': value('UI', FAIL_STUDY),
          '0020000E': value('UI', `1.2.3.8.${n}`),
          '00080018': value('UI', sop),
          ...(broken && { '00020010': value('UI', JPEG_LS) }),
        },
      ];
      frames[`/${failSeriesDir(n)}/instances/${sop}/frames/1`] = broken
        ? {
            body: Buffer.from('not a JPEG-LS frame'),
            contentType: 'image/jls',
            transferSyntaxUid: JPEG_LS,
          }
        : ct.frames[0];
    }
    for (const { metadata, frames: list } of [...fixtures, palette, paletteBulk]) {
      const sop = metadata['00080018'].Value[0];
      json[`/${instanceDir(sop)}/metadata`] = [metadata];
      list.forEach((frame, i) => {
        frames[`/${instanceDir(sop)}/frames/${i + 1}`] = frame;
      });
    }
    // Like IDC: the stored form only; a request for another syntax gets 406.
    upstream = http.createServer((req, res) => {
      requests.push(req.url);
      const frame = frames[req.url];
      const requested = /transfer-syntax=([\d.]+)/.exec(req.headers.accept)?.[1];
      if (frame && requested && requested !== frame.transferSyntaxUid) {
        res.writeHead(406).end();
      } else if (frame) {
        const { body, contentType } = wrapMultipart([frame]);
        res.writeHead(200, { 'Content-Type': contentType }).end(body);
      } else if (json[req.url]) {
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
        res.end(JSON.stringify(json[req.url]));
      } else {
        res.writeHead(404).end();
      }
    });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-rendered-'));
    store = directoryStore(dir);
    const upstreamUrl = await listen(upstream);
    red.BulkDataURI = `${upstreamUrl}${redPath}`;
    seriesRed.BulkDataURI = `${upstreamUrl}${seriesRedPath}`;
    server = createLocalServer(
      createContext({
        // No recompression: the JPEG XL encoder needs --experimental-vm-modules in jest.
        config: { root: '/dicomweb', upstream: upstreamUrl, rules: [] },
        store,
      })
    );
    proxyUrl = `${await listen(server)}/dicomweb`;
  });

  beforeEach(() => {
    requests = [];
  });

  afterAll(() => {
    server.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // API contract: PRX-IMP-33 (rule a), PRX-IMP-37 (rule e): a stored 8-bit JPEG baseline frame
  // that fits goes out unchanged and is stored; a larger one is fitted into the viewport
  it('gives an 8-bit JPEG frame unchanged when it fits, and fits a larger one into the viewport', async () => {
    const key = `${instanceDir(SOP.jpeg)}/frames/1/rendered`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect((await bytes(response)).equals(frameOf(SOP.jpeg).body)).toBe(true);
    expect((await store.get(key)).body.equals(frameOf(SOP.jpeg).body)).toBe(true);
    requests = [];
    await fetch(`${proxyUrl}/${key}`);
    expect(requests).toEqual([]);

    const small = await bytes(await fetch(`${proxyUrl}/${key}?viewport=32,32`));
    expect(jpegSize(small)).toEqual({ rows: 32, columns: 32 });
    expect((await fetch(`${proxyUrl}/${key}?viewport=,32`)).status).toBe(400);
    expect((await fetch(`${proxyUrl}/${key}?viewport=16,16`)).status).toBe(400);
    // A source region needs whole pixels, and sides of 32 or more
    expect((await fetch(`${proxyUrl}/${key}?viewport=32,32,0,0,16,16`)).status).toBe(400);
    // A quality re-encodes the frame (rule c), also when the frame fits
    const low = await bytes(await fetch(`${proxyUrl}/${key}?quality=10`));
    expect([jpegSize(low), low.equals(frameOf(SOP.jpeg).body)]).toEqual([
      { rows: 64, columns: 64 },
      false,
    ]);
  });

  // API contract: PRX-IMP-34 (rule b), a whole slide image uses its THUMBNAIL instance
  it('uses the THUMBNAIL instance for the thumbnail of a VOLUME instance and of its series', async () => {
    const expected = frameOf(SOP.thumbnail).body;
    const response = await fetch(`${proxyUrl}/${instanceDir(SOP.volume)}/thumbnail`);
    expect((await bytes(response)).equals(expected)).toBe(true);
    expect(requests).toContain(`/${instanceDir(SOP.thumbnail)}/frames/1`);
    expect(requests.some(url => url.startsWith(`/${instanceDir(SOP.volume)}/frames`))).toBe(false);
    const series = await fetch(`${proxyUrl}/${seriesDir}/thumbnail`);
    expect((await bytes(series)).equals(expected)).toBe(true);
  });

  // User behaviour: PRX-USR-4, a study thumbnail from the first series that gives one (D12)
  it('stores the study thumbnail of the first image series, and skips a SEG series', async () => {
    const expected = frameOf(SOP.thumbnail).body;
    const response = await fetch(`${proxyUrl}/studies/${STUDY}/thumbnail`);
    expect((await bytes(response)).equals(expected)).toBe(true);
    expect((await store.get(`studies/${STUDY}/thumbnail`)).body.equals(expected)).toBe(true);
    expect(requests.some(url => url.includes('/series/9.9/'))).toBe(false);
  });

  // User behaviour: PRX-USR-4, a series that fails to render does not stop a study thumbnail
  it('gives the study thumbnail of the second series when the first series fails to render', async () => {
    const response = await fetch(`${proxyUrl}/studies/${FAIL_STUDY}/thumbnail`);
    expect(response.status).toBe(200);
    expect(jpegSize(await bytes(response))).toEqual({ rows: 64, columns: 64 });
    expect(requests).toContain(`/${failSeriesDir(1)}/instances/1.2.3.8.1.1/frames/1`);
  });

  // API contract: PRX-IMP-9, a store error ends a study thumbnail; it does not skip the series
  it('gives 500 for a study thumbnail when the store fails', async () => {
    const { get } = store;
    store.get = async key => {
      if (key.includes(`/series/${SERIES}/`)) {
        throw new Error('SlowDown');
      }
      return get(key);
    };
    try {
      const response = await fetch(`${proxyUrl}/studies/${STUDY}/thumbnail?quality=90`);
      expect(response.status).toBe(500);
    } finally {
      store.get = get;
    }
  });

  // API contract: PRX-IMP-35 (rule c), a 12-bit frame is decoded, windowed, and encoded as JPEG
  it('renders a 12-bit frame as a JPEG, and stores it at the rendered key', async () => {
    const key = `${instanceDir(SOP.ct)}/rendered`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    const body = await bytes(response);
    const info = { rows: 64, columns: 64, samplesPerPixel: 1, bitsAllocated: 8 };
    const pixels = await decodeFrame(body, info, JPEG_BASELINE);
    // The window 40 / 400 maps the ramp to 0 at the left, 255 at the right
    expect([pixels[0] < 8, Math.abs(pixels[32] - 130) < 8, pixels[63] > 247]).toEqual([
      true,
      true,
      true,
    ]);
    expect((await store.get(key)).body.equals(body)).toBe(true);
  });

  // API contract: PRX-USR-21, a 6-value viewport renders the source region `sx,sy,sw,sh`
  it('renders the source region of a viewport', async () => {
    const key = `${instanceDir(SOP.ct)}/rendered`;
    const body = await bytes(await fetch(`${proxyUrl}/${key}?viewport=64,64,32,0,32,64`));
    expect(jpegSize(body)).toEqual({ rows: 64, columns: 32 });
    const info = { rows: 64, columns: 32, samplesPerPixel: 1, bitsAllocated: 8 };
    const pixels = await decodeFrame(body, info, JPEG_BASELINE);
    // The right half of the ramp: about 130 at the left, 255 at the right
    expect([Math.abs(pixels[0] - 130) < 8, pixels[31] > 247]).toEqual([true, true]);
  });

  // User behaviour: PRX-USR-21, a PALETTE COLOR frame shows the colours of its palette, also
  // when the upstream sends the palette data as bulkdata, also for a series thumbnail
  it.each([
    `${instanceDir(PALETTE)}/rendered`,
    `${instanceDir(PALETTE_BULK)}/rendered`,
    `${paletteSeriesDir}/thumbnail`,
  ])('renders the PALETTE COLOR frame of %s with its palette', async key => {
    const body = await bytes(await fetch(`${proxyUrl}/${key}`));
    const info = { ...jpegSize(body), samplesPerPixel: 3, bitsAllocated: 8 };
    const pixel = (await decodeFrame(body, info, JPEG_BASELINE)).subarray(0, 3);
    expect([Math.abs(pixel[0] - 128) < 12, pixel[1] < 40, pixel[2] < 40]).toEqual([
      true,
      true,
      true,
    ]);
    expect((await store.get(key)).body.equals(body)).toBe(true);
  });
});
