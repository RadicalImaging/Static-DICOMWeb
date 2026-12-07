import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { decodeFrame, imageInfoFromDict, JPEG_BASELINE } from '@dcmjs-org/commands/pixel';
import {
  unwrapMultipart,
  wrapMultipart,
} from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { createContext } from '../lib/context.mjs';
import { inProcessCompute } from '../lib/compute/inProcess.mjs';
import { frameAccept, frames as framesHandler } from '../lib/handlers/frames.mjs';
import { withoutFileMeta } from '../lib/handlers/metadata.mjs';
import { directoryStore } from '../lib/stores/directory.mjs';
import { createLocalServer } from '../lib/localServer.mjs';
import { listen } from './listen.mjs';

const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const JLS = '1.2.840.10008.1.2.4.80';
const JXL_JPEG = '1.2.840.10008.1.2.4.111';
const MPEG4 = '1.2.840.10008.1.2.4.102';
const seriesDir = 'studies/1.2.3/series/1.2.3.4';
const instanceDir = sop => `${seriesDir}/instances/${sop}`;

const value = (vr, v) => ({ vr, Value: [v] });
const instance = (sop, sopClass, transferSyntax, image) => ({
  '00020010': value('UI', transferSyntax),
  '00080016': value('UI', sopClass),
  '00080018': value('UI', sop),
  '0020000D': value('UI', '1.2.3'),
  '0020000E': value('UI', '1.2.3.4'),
  '00280010': value('US', image.rows),
  '00280011': value('US', image.columns),
  '00280002': value('US', image.samples),
  '00280004': value('CS', image.photometric),
  '00280100': value('US', image.bits),
  '00280101': value('US', image.bits),
  '00280103': value('US', 0),
});

const bytes = async response => Buffer.from(await response.arrayBuffer());

describe('frame and bulkdata handlers', () => {
  const ct = instance('1.2.3.4.1', '1.2.840.10008.5.1.4.1.1.2', EXPLICIT_LE, {
    rows: 4,
    columns: 4,
    samples: 1,
    photometric: 'MONOCHROME2',
    bits: 16,
  });
  const wsi = instance('1.2.3.4.2', '1.2.840.10008.5.1.4.1.1.77.1.6', JPEG_BASELINE, {
    rows: 16,
    columns: 16,
    samples: 3,
    photometric: 'YBR_FULL_422',
    bits: 8,
  });
  const video = instance('1.2.3.4.3', '1.2.840.10008.5.1.4.1.1.77.1.1.1', MPEG4, {
    rows: 16,
    columns: 16,
    samples: 3,
    photometric: 'YBR_PARTIAL_420',
    bits: 8,
  });
  // A video transfer syntax with a SOP class that is not a video class
  const usVideo = instance('1.2.3.4.6', '1.2.840.10008.5.1.4.1.1.3.1', MPEG4, {
    rows: 16,
    columns: 16,
    samples: 3,
    photometric: 'YBR_PARTIAL_420',
    bits: 8,
  });
  const rgb = (sop, columns, planar) => ({
    ...instance(sop, '1.2.840.10008.5.1.4.1.1.7', EXPLICIT_LE, {
      rows: 1,
      columns,
      samples: 3,
      photometric: 'RGB',
      bits: 8,
    }),
    '00280006': value('US', planar),
  });
  // Native RGB of 4 pixels with PlanarConfiguration 1 (RRRR GGGG BBBB), and interleaved
  const planarRgb = rgb('1.2.3.4.8', 4, 1);
  const planarPixels = Buffer.from([255, 0, 0, 10, 0, 255, 0, 20, 0, 0, 255, 30]);
  const interleavedPixels = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]);
  // 3 columns: the test compute fails this encode
  const failingRgb = rgb('1.2.3.4.9', 3, 0);
  const ctPixels = Buffer.from(Uint16Array.from({ length: 16 }, (_, i) => i * 300).buffer);
  const videoBytes = Buffer.from('not really an mpeg-4 stream');
  /** Path to the stored frame of the fake upstream: `{transferSyntaxUid, contentType, body}` */
  const frames = {};
  const responses = {};
  const encodes = [];
  let accepts;
  let requests;
  let upstream;
  let server;
  let store;
  let dir;
  let proxyUrl;

  beforeAll(async () => {
    // shortcut: a stand-in JPEG; the JPEG encoder of the codec package fails in node.
    const jpeg = Buffer.from('a JPEG baseline codestream');
    upstream = http.createServer((req, res) => {
      requests.push(req.url);
      accepts.push(req.headers.accept);
      if (req.url.includes('/rendered?viewport=256,256')) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('a rendered JPEG');
        return;
      }
      const frame = frames[req.url];
      if (frame) {
        // Like IDC: the stored form only; a different requested syntax is not served.
        const requested = /transfer-syntax=([\d.]+)/.exec(req.headers.accept)?.[1];
        // A frame with no syntax is sent for any request, with no transfer-syntax parameter.
        if (requested && frame.transferSyntaxUid && requested !== frame.transferSyntaxUid) {
          res.writeHead(406).end();
          return;
        }
        const { body, contentType } = wrapMultipart([frame]);
        res.writeHead(200, { 'Content-Type': contentType }).end(body);
        return;
      }
      const json = responses[req.url];
      if (json) {
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' }).end(JSON.stringify(json));
        return;
      }
      // Like IDC: 502 for the metadata of an unknown instance. Also for a known instance with no
      // response here, so that the other tests run the unknown-instance check on that path.
      res.writeHead(/\/instances\/[\d.]+\/metadata$/.test(req.url) ? 502 : 404).end();
    });
    const upstreamUrl = await listen(upstream);
    ct['00131010'] = {
      vr: 'UN',
      BulkDataURI: `${upstreamUrl}/bulk/${instanceDir('1.2.3.4.1')}/bulkdata/00131010`,
    };
    // A BulkDataURI with a query string has no key form (D7)
    ct['00420012'] = { vr: 'OB', BulkDataURI: `${upstreamUrl}/wado?tag=00420012&part=1` };
    frames['/wado?tag=00420012&part=1'] = {
      contentType: 'application/octet-stream',
      body: Buffer.from('EFGH'),
    };
    const noSyntax = { ...ct, '00080018': value('UI', '1.2.3.4.4') };
    // Stored as JPEG-LS; the upstream sends the codestream with no transfer-syntax parameter.
    const jlsNoParameter = {
      ...ct,
      '00080018': value('UI', '1.2.3.4.7'),
      '00020010': value('UI', JLS),
    };
    delete noSyntax['00020010'];
    frames[`/bulk/${instanceDir('1.2.3.4.1')}/bulkdata/00131010`] = {
      contentType: 'application/octet-stream',
      body: Buffer.from('ABCD'),
    };
    for (const [dict, frame] of [
      [
        ct,
        { transferSyntaxUid: EXPLICIT_LE, contentType: 'application/octet-stream', body: ctPixels },
      ],
      [
        wsi,
        { transferSyntaxUid: JPEG_BASELINE, contentType: 'image/jpeg', body: Buffer.from(jpeg) },
      ],
      [video, { transferSyntaxUid: MPEG4, contentType: 'video/mp4', body: videoBytes }],
      [usVideo, { transferSyntaxUid: MPEG4, contentType: 'video/mp4', body: videoBytes }],
      [
        noSyntax,
        { transferSyntaxUid: EXPLICIT_LE, contentType: 'application/octet-stream', body: ctPixels },
      ],
      [jlsNoParameter, { contentType: 'image/jls', body: Buffer.from('a JPEG-LS codestream') }],
      [
        planarRgb,
        {
          transferSyntaxUid: EXPLICIT_LE,
          contentType: 'application/octet-stream',
          body: planarPixels,
        },
      ],
      [
        failingRgb,
        {
          transferSyntaxUid: EXPLICIT_LE,
          contentType: 'application/octet-stream',
          body: interleavedPixels.subarray(0, 9),
        },
      ],
    ]) {
      const dirOf = instanceDir(dict['00080018'].Value[0]);
      responses[`/${dirOf}/metadata`] = [dict];
      frames[`/${dirOf}/frames/1`] = frame;
    }
    frames[`/${instanceDir('1.2.3.4.1')}/frames/2`] =
      frames[`/${instanceDir('1.2.3.4.1')}/frames/1`];
    frames[`/${instanceDir('1.2.3.4.1')}`] = {
      transferSyntaxUid: EXPLICIT_LE,
      contentType: 'application/dicom',
      body: Buffer.from('a Part 10 file'),
    };
    responses[`/${seriesDir}/metadata`] = [ct, wsi, video];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-frames-'));
    store = directoryStore(dir);
    server = createLocalServer(
      createContext({
        config: { root: '/dicomweb', upstream: upstreamUrl, variants: ['jls', 'jxl', 'jpeg'] },
        store,
        // The codec tests of dcmjs-commands cover the transcode; this records the request.
        compute: {
          encode: options => {
            encodes.push(options);
            if (options.imageInfo.columns === 3) {
              throw new Error('a test encode failure');
            }
            return options.targetUid === JXL_JPEG
              ? Buffer.from('a JPEG XL codestream')
              : inProcessCompute.encode(options);
          },
        },
      })
    );
    proxyUrl = `${await listen(server)}/dicomweb`;
  });

  beforeEach(() => {
    accepts = [];
    requests = [];
  });

  afterAll(() => {
    server.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const storedPart = async key => unwrapMultipart((await store.get(key)).body)[0];

  // User behaviour: PRX-USR-14, PRX-USR-2, PRX-IMP-15, D5
  it('stores an uncompressed grayscale frame as JPEG-LS, pixel-exact, and gives the same bytes twice', async () => {
    const url = `${proxyUrl}/${instanceDir('1.2.3.4.1')}/frames/1`;
    const first = await fetch(url);
    expect(first.status).toBe(200);
    const firstBytes = await bytes(first);
    // The metadata holds the destination (D6), the upstream refuses it, and the default follows.
    expect(accepts.find(a => a.includes('transfer-syntax'))).toContain(`transfer-syntax=${JLS}`);
    const part = await storedPart(`${instanceDir('1.2.3.4.1')}/frames/1`);
    expect(part.transferSyntaxUid).toBe(JLS);
    const decoded = await decodeFrame(part.body, imageInfoFromDict(ct), JLS);
    expect(Buffer.from(decoded)).toEqual(ctPixels);

    const upstreamCalls = requests.length;
    const second = await fetch(url);
    expect(await bytes(second)).toEqual(firstBytes);
    expect(requests.length).toBe(upstreamCalls);
  });

  // User behaviour: PRX-USR-5, Q20
  it('gives a permitted single-part variant with no multipart wrapper', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.1')}/frames/1.jls`);
    expect(response.headers.get('content-type')).toBe('image/jls');
    const body = await bytes(response);
    expect(body.subarray(0, 2).toString()).not.toBe('--');
    expect(body).toEqual((await storedPart(`${instanceDir('1.2.3.4.1')}/frames/1`)).body);
    expect((await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.1')}/frames/1.jp2`)).status).toBe(406);
  });

  // User behaviour: Q20, no lossy variant of lossless data
  it('refuses a lossy variant of a lossless stored frame, with no upstream frame request', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.1')}/frames/1.jpeg`);
    expect(response.status).toBe(406);
    expect(requests.some(url => url.includes('/frames/'))).toBe(false);
  });

  // User behaviour: PRX-USR-14 (repeat), the answer for several frames has the same bytes
  it('gives the same bytes for a repeat of a request for several frames', async () => {
    const url = `${proxyUrl}/${instanceDir('1.2.3.4.1')}/frames/1,2`;
    const first = await bytes(await fetch(url));
    expect(unwrapMultipart(first)).toHaveLength(2);
    expect(await bytes(await fetch(url))).toEqual(first);
  });

  // User behaviour: PRX-IMP-16, a part with no transfer-syntax parameter has the requested syntax
  it('stores a frame with no transfer-syntax parameter in the syntax that the proxy requested', async () => {
    const encoded = encodes.length;
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.7')}/frames/1`);
    expect(response.status).toBe(200);
    const part = await storedPart(`${instanceDir('1.2.3.4.7')}/frames/1`);
    expect(part.transferSyntaxUid).toBe(JLS);
    expect(part.body.toString()).toBe('a JPEG-LS codestream');
    expect(encodes.length).toBe(encoded);
  });

  // User behaviour: Q17, D5 (the stored form is requested)
  it('stores a JPEG WSI frame as JPEG XL JPEG recompression', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.2')}/frames/1`);
    expect(response.status).toBe(200);
    expect(accepts.find(a => a.includes('transfer-syntax'))).toContain(
      `transfer-syntax=${JPEG_BASELINE}`
    );
    expect(encodes.at(-1)).toMatchObject({ sourceUid: JPEG_BASELINE, targetUid: JXL_JPEG });
    expect((await storedPart(`${instanceDir('1.2.3.4.2')}/frames/1`)).transferSyntaxUid).toBe(
      JXL_JPEG
    );
  });

  // User behaviour: PRX-USR-5, Q20 (the .jxl variant of a stored JPEG XL frame)
  it('gives the stored JPEG XL frame as the single-part jxl variant', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.2')}/frames/1.jxl`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jxl');
    expect(await bytes(response)).toEqual(
      (await storedPart(`${instanceDir('1.2.3.4.2')}/frames/1`)).body
    );
  });

  // User behaviour: PRX-USR-16, PRX-IMP-18 (a video SOP class, or a video transfer syntax)
  it.each([
    ['a video SOP class', '1.2.3.4.3'],
    ['a video transfer syntax', '1.2.3.4.6'],
  ])('stores the frames of an instance with %s unchanged', async (_, sop) => {
    const encoded = encodes.length;
    const response = await fetch(`${proxyUrl}/${instanceDir(sop)}/frames/1`);
    expect(response.status).toBe(200);
    expect(accepts.find(a => a.includes('transfer-syntax'))).toContain('transfer-syntax=*');
    const part = await storedPart(`${instanceDir(sop)}/frames/1`);
    expect(part.transferSyntaxUid).toBe(MPEG4);
    expect(part.body).toEqual(videoBytes);
    expect(encodes.length).toBe(encoded);
  });

  // User behaviour: D5, metadata with no transfer syntax gives the Q30 request form
  it('requests Explicit VR Little Endian when the metadata has no transfer syntax', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.4')}/frames/1`);
    expect(response.status).toBe(200);
    expect(accepts.filter(a => a.includes('transfer-syntax'))).toEqual([
      `multipart/related; type="application/octet-stream"; transfer-syntax=${EXPLICIT_LE}`,
    ]);
    expect((await storedPart(`${instanceDir('1.2.3.4.4')}/frames/1`)).transferSyntaxUid).toBe(JLS);
  });

  // User behaviour: D7, the bulkdata key of the stored metadata gives the upstream bulkdata
  it('stores bulkdata at the key of the stored BulkDataURI', async () => {
    const key = `${instanceDir('1.2.3.4.1')}/bulkdata/00131010`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.status).toBe(200);
    expect((await storedPart(key)).body.toString()).toBe('ABCD');
  });

  // User behaviour: PRX-USR-3, a BulkDataURI with a query string resolves through the proxy
  it('serves a BulkDataURI with a query string through its hashed key', async () => {
    const metadataUrl = `${proxyUrl}/${instanceDir('1.2.3.4.1')}/metadata`;
    const [metadata] = await (await fetch(metadataUrl)).json();
    const uri = metadata['00420012'].BulkDataURI;
    expect(uri).toMatch(/^\.\/bulkdata\/hash\/[0-9a-f]{32}$/);
    const response = await fetch(new URL(uri, metadataUrl));
    expect(response.status).toBe(200);
    expect(requests).toContain('/wado?tag=00420012&part=1');
    const stored = await storedPart(`${instanceDir('1.2.3.4.1')}/${uri.slice(2)}`);
    expect(stored.body.toString()).toBe('EFGH');
  });

  // User behaviour: PRX-USR-4, a thumbnail with no stored data, from the store the second time
  it('stores the upstream rendered frame as the instance and series thumbnail', async () => {
    const key = `${instanceDir('1.2.3.4.1')}/thumbnail`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(await response.text()).toBe('a rendered JPEG');
    expect((await store.get(key)).body.toString()).toBe('a rendered JPEG');
    requests = [];
    await fetch(`${proxyUrl}/${key}`);
    expect(requests).toEqual([]);

    expect((await fetch(`${proxyUrl}/${seriesDir}/thumbnail`)).status).toBe(200);
    // The middle instance of [ct, wsi, video]
    expect(requests.some(url => url.includes('/instances/1.2.3.4.2/frames/1/rendered'))).toBe(true);
    expect((await store.get(`${seriesDir}/thumbnail`)).body.toString()).toBe('a rendered JPEG');
  });

  // User behaviour: PRX-USR-4, a study thumbnail from the first series that gives one
  it('stores the study thumbnail of the first image series, and skips a SEG series', async () => {
    responses['/studies/1.2.3/series'] = [
      {
        '00200011': value('IS', 1),
        '00080060': value('CS', 'SEG'),
        '0020000E': value('UI', '9.9'),
      },
      {
        '00200011': value('IS', 2),
        '00080060': value('CS', 'CT'),
        '0020000E': value('UI', '1.2.3.4'),
      },
    ];
    requests = [];
    const response = await fetch(`${proxyUrl}/studies/1.2.3/thumbnail`);
    expect(response.status).toBe(200);
    expect((await store.get('studies/1.2.3/thumbnail')).body.toString()).toBe('a rendered JPEG');
    expect(requests.some(url => url.includes('/series/9.9/'))).toBe(false);
  });

  // User behaviour: PRX-USR-4, the exception for video
  it('gives 404 for the thumbnail of a video instance', async () => {
    expect((await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.3')}/thumbnail`)).status).toBe(404);
  });

  // User behaviour: PRX-USR-4, a non-image instance has no thumbnail and no rendered request
  it('gives 404 for the thumbnail of a SEG instance, with no rendered request', async () => {
    const sop = '1.2.3.4.5';
    responses[`/${instanceDir(sop)}/metadata`] = [
      { ...ct, '00080018': value('UI', sop), '00080060': value('CS', 'SEG') },
    ];
    expect((await fetch(`${proxyUrl}/${instanceDir(sop)}/thumbnail`)).status).toBe(404);
    expect(requests.some(url => url.includes('/rendered'))).toBe(false);
  });

  // API contract: PRX-IMP-26, a stored frame is read with its Content-Encoding and never replaced
  it('reads a gzip stored frame, and does not replace a stored frame that it cannot read', async () => {
    const gzipKey = `${instanceDir('1.2.3.4.4')}/frames/2`;
    const codestream = Buffer.from('a JPEG-LS codestream');
    const wrapped = wrapMultipart([
      { body: codestream, contentType: 'image/jls', transferSyntaxUid: JLS },
    ]);
    const gzipped = gzipSync(wrapped.body);
    await store.put(gzipKey, gzipped, {
      contentType: wrapped.contentType,
      contentEncoding: 'gzip',
    });
    const response = await fetch(`${proxyUrl}/${gzipKey}.jls`);
    expect(response.status).toBe(200);
    expect(await bytes(response)).toEqual(codestream);
    expect((await store.get(gzipKey)).body).toEqual(gzipped);

    const damagedKey = `${instanceDir('1.2.3.4.4')}/frames/3`;
    await store.put(damagedKey, Buffer.from('not multipart'), { contentType: 'multipart/related' });
    expect((await fetch(`${proxyUrl}/${damagedKey}.jls`)).status).toBe(500);
    expect((await store.get(damagedKey)).body.toString()).toBe('not multipart');
    expect(requests.some(url => url.includes('/frames/'))).toBe(false);
  });

  // User behaviour: a Part 10 miss stores the instance in the form of create-dicomweb
  // User behaviour: PRX-USR-7, PRX-IMP-16, a planar colour frame is encoded as planar data.
  // The stored metadata says planar 0 (the final form); the upstream frame is planar 1.
  it('encodes a native planar colour frame with the upstream header, within 3 upstream requests', async () => {
    const dirOf = instanceDir('1.2.3.4.8');
    expect((await fetch(`${proxyUrl}/${dirOf}/metadata`)).status).toBe(200);
    const [metadata] = await (await fetch(`${proxyUrl}/${dirOf}/metadata`)).json();
    expect(metadata['00280006'].Value[0]).toBe(0);
    requests = [];
    encodes.length = 0;
    expect((await fetch(`${proxyUrl}/${dirOf}/frames/1`)).status).toBe(200);
    expect(requests.length).toBeLessThanOrEqual(3);
    expect(encodes[0].imageInfo).toMatchObject({ planarConfiguration: 1, photometric: 'RGB' });
    expect(encodes[0].frame).toEqual(planarPixels);
  });

  // User behaviour: Q16, an encode failure stores the original frame in its own syntax
  it('stores the original frame when the encode fails', async () => {
    const dirOf = instanceDir('1.2.3.4.9');
    expect((await fetch(`${proxyUrl}/${dirOf}/frames/1`)).status).toBe(200);
    const part = await storedPart(`${dirOf}/frames/1`);
    expect(part.transferSyntaxUid).toBe(EXPLICIT_LE);
    expect(part.body).toEqual(interleavedPixels.subarray(0, 9));
  });

  // User behaviour: Q20, PRX-USR-5, a lossy variant of data that is already lossy
  it('gives the JPEG variant of a frame stored as JPEG XL recompression of JPEG', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.2')}/frames/1.jpeg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
  });

  it('stores a Part 10 instance with transfer-syntax=*', async () => {
    const response = await fetch(`${proxyUrl}/${instanceDir('1.2.3.4.1')}`);
    expect(response.status).toBe(200);
    expect(accepts).toEqual(['multipart/related; type="application/dicom"; transfer-syntax=*']);
    const [part] = unwrapMultipart(await bytes(response));
    expect(part.contentType).toBe('application/dicom');
    expect(part.body.toString()).toBe('a Part 10 file');
    expect((await store.get(instanceDir('1.2.3.4.1'))).contentEncoding).toBe('gzip');
  });

  // API contract: PRX-USR-20, PRX-IMP-25, an upstream 502 for an unknown instance gives 404
  it('gives 404 for an instance that the series does not hold, and keeps 502 for one it holds', async () => {
    // Series that no other test reads, so that the proxy gets their metadata from the upstream
    const [held, other] = ['studies/1.2.3/series/1.2.3.5', 'studies/1.2.3/series/1.2.3.6'];
    for (const series of [held, other]) {
      responses[`/${series}/metadata`] = [{ ...ct, '00080018': value('UI', '1.2.3.5.1') }];
    }
    expect((await fetch(`${proxyUrl}/${held}/instances/1.2.3.5.1/metadata`)).status).toBe(502);
    requests = [];
    expect((await fetch(`${proxyUrl}/${other}/instances/1.2.3.5.99/frames/1`)).status).toBe(404);
    expect(requests).toEqual([`/${other}/instances/1.2.3.5.99/metadata`, `/${other}/metadata`]);
  });
});

// API contract: an empty frame list never reaches the multipart wrap
describe('frames', () => {
  it('returns 400 for an empty frame list', async () => {
    expect((await framesHandler({ frames: [] }, undefined, {})).status).toBe(400);
  });
});

// API contract: PRX-IMP-16, the metadata of recompressed colour data describes the stored frames
describe('withoutFileMeta', () => {
  it('sets PlanarConfiguration 0 when the rule recompresses colour data', () => {
    const rgb = instance('1.2.3.9', '1.2.840.10008.5.1.4.1.1.7', EXPLICIT_LE, {
      rows: 4,
      columns: 4,
      samples: 3,
      photometric: 'RGB',
      bits: 8,
    });
    const [result] = withoutFileMeta([{ ...rgb, '00280006': value('US', 1) }]);
    expect(result['00083002'].Value).toEqual(['1.2.840.10008.1.2.4.110']);
    expect(result['00280006'].Value).toEqual([0]);
    expect(result['00280004'].Value).toEqual(['RGB']);
  });
});

// API contract: D5, the request form of a final form
describe('frameAccept', () => {
  const syntaxOf = uid => /transfer-syntax=([\d.]+)/.exec(frameAccept(uid))[1];
  it('asks for JPEG baseline for .111, the syntax itself when the upstream sends it, else Explicit VR LE', () => {
    expect(syntaxOf(JXL_JPEG)).toBe(JPEG_BASELINE);
    expect(syntaxOf(JLS)).toBe(JLS);
    expect(syntaxOf(MPEG4)).toBe(EXPLICIT_LE);
    expect(syntaxOf('1.2.840.10008.1.2')).toBe(EXPLICIT_LE);
  });
});
