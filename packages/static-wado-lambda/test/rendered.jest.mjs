import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { wrapMultipart } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { renderFixtures, STUDY, SERIES, SOP } from '../../static-wado-util/test/renderFixtures.mjs';
import { createContext } from '../lib/context.mjs';
import { directoryStore } from '../lib/stores/directory.mjs';
import { createLocalServer } from '../lib/localServer.mjs';
import { listen } from './listen.mjs';

const seriesDir = `studies/${STUDY}/series/${SERIES}`;
const instanceDir = sop => `${seriesDir}/instances/${sop}`;
const value = (vr, v) => ({ vr, Value: [v] });
const bytes = async response => Buffer.from(await response.arrayBuffer());

// The rendered resources and thumbnails, rendered by the proxy (PRX-USR-4, PRX-USR-20)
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
    for (const { metadata, frames: list } of fixtures) {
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
    server = createLocalServer(
      createContext({
        // No recompression: the JPEG XL encoder needs --experimental-vm-modules in jest.
        config: { root: '/dicomweb', upstream: await listen(upstream), rules: [] },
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

  // API contract: PRX-IMP-33 (rule a), a stored 8-bit JPEG baseline frame goes out unchanged
  it('gives the stored JPEG baseline bytes of an 8-bit frame unchanged, and stores them', async () => {
    const key = `${instanceDir(SOP.jpeg)}/frames/1/rendered`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect((await bytes(response)).equals(frameOf(SOP.jpeg).body)).toBe(true);
    expect((await store.get(key)).body.equals(frameOf(SOP.jpeg).body)).toBe(true);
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

  // API contract: PRX-IMP-35 (rule c), a 12-bit frame is decoded, windowed, and encoded as JPEG
  it('renders a 12-bit frame as a JPEG, and stores it at the rendered key', async () => {
    const key = `${instanceDir(SOP.ct)}/rendered`;
    const response = await fetch(`${proxyUrl}/${key}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    const body = await bytes(response);
    expect(body.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect((await store.get(key)).body.equals(body)).toBe(true);
  });
});
