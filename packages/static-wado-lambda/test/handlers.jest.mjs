import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createMain } from '@radicalimaging/create-dicomweb';
import { createVerboseLog } from '@radicalimaging/static-wado-util';
import { fileToKey } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { createContext } from '../lib/context.mjs';
import { handle } from '../lib/handle.mjs';
import { mapRequest } from '../lib/edge/mapRequest.mjs';
import { directoryStore } from '../lib/stores/directory.mjs';
import { createLocalServer } from '../lib/localServer.mjs';
import { listen } from './listen.mjs';

const studyUID = '1.2.3';
const seriesUID = '1.2.3.4';
const sops = ['1.2.3.4.1', '1.2.3.4.2'];
const seriesDir = `studies/${studyUID}/series/${seriesUID}`;
const idcBulk = 'https://upstream.example/bulk/current/root/dicomWeb';

/** An instance in the form of the IDC metadata: absolute BulkDataURI values on a `/bulk` path */
const upstreamInstance = sop => {
  const instanceUrl = `${idcBulk}/${seriesDir}/instances/${sop}/bulkdata`;
  return {
    '00020001': { vr: 'OB', BulkDataURI: `${instanceUrl}/00020001` },
    '00020010': { vr: 'UI', Value: ['1.2.840.10008.1.2.4.50'] },
    '0020000D': { vr: 'UI', Value: [studyUID] },
    '0020000E': { vr: 'UI', Value: [seriesUID] },
    '00080018': { vr: 'UI', Value: [sop] },
    '00131010': { vr: 'UN', BulkDataURI: `${instanceUrl}/00131010` },
    '7FE00010': { vr: 'OW', BulkDataURI: `${instanceUrl}/7FE00010` },
  };
};

const readStored = async (store, key) => {
  const stored = await store.get(key);
  return stored && JSON.parse(gunzipSync(stored.body).toString());
};

/** Each BulkDataURI of a metadata document, resolved against the URL of the document */
const resolvedBulkData = (metadata, documentKey) =>
  metadata.flatMap(instance =>
    Object.values(instance)
      .filter(value => value.BulkDataURI)
      .map(value => new URL(value.BulkDataURI, `http://host/${documentKey}`).pathname.slice(1))
  );

describe('metadata and query handlers', () => {
  let upstream;
  let upstreamUrl;
  let responses;
  let requests;
  let store;
  let dir;
  let server;
  let proxyUrl;

  beforeAll(async () => {
    responses = {
      [`/${seriesDir}/metadata`]: sops.map(upstreamInstance),
    };
    requests = [];
    upstream = http.createServer((req, res) => {
      requests.push(req.url);
      const body = responses[req.url];
      if (body === null) {
        res.writeHead(204).end();
        return;
      }
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' }).end(JSON.stringify(body));
    });
    upstreamUrl = await listen(upstream);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-handlers-'));
    store = directoryStore(path.join(dir, 'store'));
    server = createLocalServer(
      createContext({ config: { root: '/dicomweb', upstream: upstreamUrl }, store })
    );
    proxyUrl = `${await listen(server)}/dicomweb`;
  });

  afterAll(() => {
    server.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // User behaviour: PRX-IMP-6, PRX-IMP-27, PRX-USR-1
  it('stores the series and instance metadata on a miss, and serves the next request from the store', async () => {
    const first = await fetch(`${proxyUrl}/${seriesDir}/metadata`);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(await readStored(store, `${seriesDir}/metadata`)).toEqual(firstBody);
    // PRX-IMP-16: no group 0002; the stored transfer syntax becomes (0008,3002)
    expect(Object.keys(firstBody[0]).filter(tag => tag.startsWith('0002'))).toEqual([]);
    expect(firstBody[0]['00083002'].Value).toEqual(['1.2.840.10008.1.2.4.50']);
    for (const sop of sops) {
      expect(await store.exists(`${seriesDir}/instances/${sop}/metadata`)).toBe(true);
    }

    const upstreamCalls = requests.length;
    const second = await fetch(`${proxyUrl}/${seriesDir}/metadata`);
    expect(await second.json()).toEqual(firstBody);
    expect(requests.length).toBe(upstreamCalls);
  });

  // User behaviour: PRX-USR-3, the stored BulkDataURI values resolve through the proxy URL
  it('stores BulkDataURI values that resolve to the keys of the instance', async () => {
    const expected = sop => [
      `${seriesDir}/instances/${sop}/bulkdata/00131010`,
      `${seriesDir}/instances/${sop}/frames`,
    ];
    const seriesKey = `${seriesDir}/metadata`;
    expect(resolvedBulkData(await readStored(store, seriesKey), seriesKey)).toEqual(
      sops.flatMap(expected)
    );
    const instanceKey = `${seriesDir}/instances/${sops[0]}/metadata`;
    expect(resolvedBulkData(await readStored(store, instanceKey), instanceKey)).toEqual(
      expected(sops[0])
    );
  });

  // User behaviour: PRX-USR-6, the exact-UID study query stores the file that create-dicomweb writes
  it('stores an exact-UID study query in the create-dicomweb form', async () => {
    createVerboseLog(false, { quiet: true });
    const dicomdir = path.join(dir, 'create-dicomweb');
    const testFile = path.resolve(__dirname, '../../../testdata/dcm/Dummy/D3A3B6E7.dcm');
    await createMain([testFile], { dicomdir, studyIndex: false });
    const [study] = fs.readdirSync(path.join(dicomdir, 'studies'));
    const file = `studies/${study}/index.json.gz`;
    const written = JSON.parse(gunzipSync(fs.readFileSync(path.join(dicomdir, file))).toString());
    responses[`/studies?StudyInstanceUID=${study}`] = written;

    const response = await fetch(`${proxyUrl}/studies?StudyInstanceUID=${study}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(written);
    expect(await readStored(store, fileToKey(file))).toEqual(written);
  }, 60_000);

  // User behaviour: PRX-USR-6, Q19, a query with another filter passes through and is not stored
  it.each([
    ['another filter', 'studies?StudyInstanceUID=9.8.7&PatientName=ZZZ'],
    ['a UID list', 'studies?StudyInstanceUID=9.8.7%2C9.8.6'],
  ])('passes an exact-UID query with %s through, and does not store it', async (_, query) => {
    responses[`/${query}`] = [];
    requests.length = 0;
    const response = await fetch(`${proxyUrl}/${query}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('max-age=60');
    expect(requests).toEqual([`/${query}`]);
    expect(await store.exists('studies/9.8.7')).toBe(false);
  });

  // User behaviour: PRX-USR-6, D15, a search with no match answers 200 `[]`, and the series list
  // of a missing study answers 404; both with a short cache time, and not stored (PRX-IMP-26).
  // The edge maps the path forms `studies/<x>` and `studies/<s>/series/<x>` to the search keys.
  // An upstream URL of null makes the upstream answer 404, else it answers 204.
  it.each([
    ['studies?StudyInstanceUID=9.9.1', '/studies?StudyInstanceUID=9.9.1', 200],
    [
      'studies/9.9.6/series?SeriesInstanceUID=9.9.7',
      '/studies/9.9.6/series?SeriesInstanceUID=9.9.7',
      200,
    ],
    [
      'studies/9.9.8/series/9.9.9/instances?SOPInstanceUID=1',
      '/studies/9.9.8/series/9.9.9/instances?SOPInstanceUID=1',
      200,
    ],
    ['studies/9.9.5', null, 200],
    ['studies/9.9.2/series', null, 404],
    ['studies/9.9.3/series/9.9.4', '/studies/9.9.3/series?SeriesInstanceUID=9.9.4', 200],
  ])('answers %s with no match (upstream %s): %i', async (query, upstreamUrl, status) => {
    if (upstreamUrl) {
      responses[upstreamUrl] = null;
    }
    requests.length = 0;
    const response = await fetch(`${proxyUrl}/${query}`);
    expect(response.status).toBe(status);
    // The stub answers 204 only for this URL; any other URL gets 404
    if (upstreamUrl) {
      expect(requests).toEqual([upstreamUrl]);
    }
    expect(response.headers.get('cache-control')).toBe('max-age=60');
    // The 404 has the error body of every proxy error (PRX-IMP-25)
    expect(response.headers.get('content-type')).toBe(
      status === 200 ? 'application/dicom+json' : 'application/json'
    );
    expect(await response.text()).toBe(status === 200 ? '[]' : '{"status":404}');
    expect(await store.exists(`studies/${query.match(/\d+(?:\.\d+)+/)[0]}`)).toBe(false);
  });

  // API contract: PRX-IMP-2, PRX-IMP-26, only the series query forms that the edge maps are stored
  it('stores an exact-UID series query only in the forms that the edge maps', async () => {
    const record = series => [
      { '0020000D': { vr: 'UI', Value: [studyUID] }, '0020000E': { vr: 'UI', Value: [series] } },
    ];
    responses[`/studies/${studyUID}/series?SeriesInstanceUID=1.2.3.5`] = record('1.2.3.5');
    responses['/series?SeriesInstanceUID=1.2.3.6'] = record('1.2.3.6');
    responses[
      `/studies/${studyUID}/series?SeriesInstanceUID=1.2.3.7&StudyInstanceUID=${studyUID}`
    ] = record('1.2.3.7');
    for (const [request, series, stored] of [
      [`studies/${studyUID}/series/1.2.3.5`, '1.2.3.5', true],
      ['series?SeriesInstanceUID=1.2.3.6', '1.2.3.6', false],
      [
        `studies/${studyUID}/series?SeriesInstanceUID=1.2.3.7&StudyInstanceUID=${studyUID}`,
        '1.2.3.7',
        false,
      ],
    ]) {
      const url = new URL(`${proxyUrl}/${request}`);
      const querystring = Object.fromEntries(
        [...url.searchParams].map(([k, v]) => [k, { value: v }])
      );
      const mapped = mapRequest(
        { uri: url.pathname, querystring, headers: {} },
        { root: '/dicomweb' }
      );
      expect(mapped.uri.endsWith('series-singleton.json')).toBe(stored);
      const response = await fetch(`${proxyUrl}/${request}`);
      expect(await response.json()).toEqual(record(series));
      const key = `studies/${studyUID}/series/${series}/series-singleton.json`;
      expect(await store.exists(key)).toBe(stored);
    }
  });

  // User behaviour: PRX-USR-6, D10, the series list of a permitted study, with an allowlist
  it('stores the series list of a permitted study when an allowlist is set', async () => {
    const list = [{ '0020000E': { vr: 'UI', Value: [seriesUID] } }];
    responses[`/studies/${studyUID}/series`] = list;
    const context = createContext({
      config: { root: '/dicomweb', upstream: upstreamUrl, allow: { studies: [studyUID] } },
      store,
    });
    const response = await handle(
      new Request(`http://host/dicomweb/studies/${studyUID}/series`),
      context
    );
    expect(response.status).toBe(200);
    expect(await readStored(store, fileToKey(`studies/${studyUID}/series/index.json.gz`))).toEqual(
      list
    );
  });

  // User behaviour: PRX-USR-6, PRX-USR-9, D10, PRX-USR-13, queries with an allowlist
  it('passes a query below a permitted study through, and refuses other queries with no upstream request', async () => {
    const instances = `studies/${studyUID}/series/${seriesUID}/instances`;
    responses[`/${instances}`] = [];
    const context = createContext({
      config: {
        root: '/dicomweb',
        upstream: upstreamUrl,
        allow: { studies: [studyUID] },
        collectionParameter: 'collection',
      },
      store,
    });
    const status = async query =>
      (await handle(new Request(`http://host/dicomweb/${query}`), context)).status;
    requests.length = 0;
    expect(await status(instances)).toBe(200);
    expect(requests).toEqual([`/${instances}`]);
    expect(await status('series?Modality=CT')).toBe(403);
    expect(await status('studies?collection=c&offset=5')).toBe(404);
    expect(requests).toHaveLength(1);
    // PRX-IMP-39: a successful pass-through answer with no body has no type
    jest.spyOn(context.upstream, 'request').mockResolvedValueOnce(new Response(''));
    const empty = await handle(new Request(`http://host/dicomweb/${instances}?limit=1`), context);
    expect(empty.status).toBe(200);
    expect(empty.headers.get('content-type')).toBeNull();
    // PRX-USR-22: a pass-through JSON answer is DICOM JSON
    const json = new Response('[]', { headers: { 'Content-Type': 'application/json' } });
    jest.spyOn(context.upstream, 'request').mockResolvedValueOnce(json);
    const found = await handle(new Request(`http://host/dicomweb/${instances}?limit=2`), context);
    expect(found.headers.get('content-type')).toBe('application/dicom+json');
    // Another type, for example multipart with its boundary, stays as it is
    const multipart = 'multipart/related; type="application/dicom+json"; boundary=x';
    const part = new Response('--x--', { headers: { 'Content-Type': multipart } });
    jest.spyOn(context.upstream, 'request').mockResolvedValueOnce(part);
    const kept = await handle(new Request(`http://host/dicomweb/${instances}?limit=3`), context);
    expect(kept.headers.get('content-type')).toBe(multipart);
  });
});
