// Chrome benchmark: DICOMweb series metadata vs federated documents, for each dataset in $FEDBENCH.
// usage: node driver.cjs [runs] [dataset...]
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');

const ROOT = process.env.FEDBENCH;
const CHROME = process.env.CHROME; // a Chromium executable; playwright's own when unset
const RUNS = Number(process.argv[2] || 3);
const only = process.argv.slice(3);

const walk = dir =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? walk(p) : [p];
      })
    : [];
const url = p => '/' + path.relative(ROOT, p).split(path.sep).join('/');
const gz = p => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)));

function manifest(name) {
  const studies = path.join(ROOT, name, 'dicomweb/studies');
  const dicomweb = walk(studies)
    .filter(p => /[\\/]series[\\/][^\\/]+[\\/]metadata\.gz$/.test(p))
    .map(url);
  const idRoot = path.join(ROOT, name, 'fed/identity/original/studies');
  const pRoot = path.join(ROOT, name, 'fed/identity/original/patients');
  const patientOf = {};
  for (const key of fs.readdirSync(pRoot)) {
    const p = path.join(pRoot, key, 'index.json.gz');
    for (const s of gz(p)._studies) patientOf[s.StudyInstanceUID] = url(p);
  }
  const federated = fs.readdirSync(idRoot).map(uid => {
    const base = path.join(idRoot, uid);
    const content = path.posix.normalize(
      url(base) + '/' + gz(path.join(base, 'index.json.gz'))._links.content
    );
    return { identity: url(base) + '/', content, patient: patientOf[uid] };
  });
  // DICOMweb: the series query of each study first, then the series metadata.
  const seriesQueries = fs
    .readdirSync(studies)
    .filter(u => fs.existsSync(path.join(studies, u, 'series/index.json.gz')))
    .map(u => url(path.join(studies, u, 'series/index.json.gz')));
  const singleRoot = path.join(ROOT, name, 'single/studies');
  const single = fs.existsSync(singleRoot)
    ? fs.readdirSync(singleRoot).map(u => url(path.join(singleRoot, u, 'federated')) + '/')
    : [];
  return { dicomweb: { seriesQueries, metadata: dicomweb }, federated, single };
}

const server = http.createServer((req, res) => {
  const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<html><script src="/bundle.js"></script></html>');
  }
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  if (file.endsWith('.gz')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', 'application/json');
  }
  res.end(fs.readFileSync(file));
});

// Each step runs in the page; the state stays on `window` between steps so the heap can be read.
const STEPS = {
  dicomweb: {
    async fetch({ seriesQueries, metadata }) {
      const queries = await Promise.all(seriesQueries.map(u => fetch(u).then(r => r.text())));
      queries.forEach(t => JSON.parse(t));
      const texts = await Promise.all(metadata.map(u => fetch(u).then(r => r.text())));
      window.texts = texts;
      const all = [...queries, ...texts];
      return { files: all.length, bytes: all.reduce((s, t) => s + t.length, 0) };
    },
    parse() {
      window.parsed = window.texts.map(t => JSON.parse(t));
      delete window.texts;
      return {};
    },
    ready() {
      // Each frame, as a viewer gets it: the instance, or a frameDataset view of a multi-frame instance.
      window.ready = window.parsed.map(series =>
        series.flatMap(json => {
          const instance = bench.naturalize(json);
          const n = Number(instance.NumberOfFrames) || 1;
          if (n === 1) return [instance];
          return Array.from({ length: n }, (_, f) => bench.frameDataset(instance, f + 1));
        })
      );
      delete window.parsed;
      const all = window.ready.flat();
      // A viewer pass: read the attributes that a viewer uses to sort and lay out each frame.
      const READ = [
        'SOPInstanceUID',
        'InstanceNumber',
        'Rows',
        'Columns',
        'ImagePositionPatient',
        'ImageOrientationPatient',
        'PixelSpacing',
      ];
      let present = 0;
      for (const frame of all) for (const key of READ) if (frame[key] !== undefined) present++;
      return { objects: all.length, keys: present };
    },
  },
  federated: {
    async fetch(studies) {
      const text = u => fetch(u).then(r => r.text());
      const out = await Promise.all(
        studies.map(async ({ identity, content, patient }) => {
          const [view, study, seriesIndex, patientStudy, patientDoc] = await Promise.all([
            text(content + 'views/default/index.json.gz'),
            text(identity + 'index.json.gz'),
            text(identity + 'series/index.json.gz'),
            text(identity + 'patient-study.json.gz'),
            text(patient),
          ]);
          // A client must read the view and the series index before it knows the other files.
          const v = JSON.parse(view);
          const s = JSON.parse(seriesIndex);
          const identities = [...new Set(s.map(x => x.identity))];
          const [displaySets, instanceMaps, seriesIdentities] = await Promise.all([
            Promise.all(
              v.map(d => text(`${content}displaysets/${d.DisplaySetUID}/metadata.json.gz`))
            ),
            Promise.all(v.map(d => text(`${identity}instances/${d.DisplaySetUID}.json.gz`))),
            Promise.all(
              identities.map(i => text(`${identity}series/${i}`.replace(/\.json$/, '.json.gz')))
            ),
          ]);
          return {
            view,
            study,
            seriesIndex,
            patientStudy,
            patientDoc,
            displaySets,
            instanceMaps,
            identities,
            seriesIdentities,
          };
        })
      );
      window.texts = out;
      const all = out.flatMap(o => [
        o.view,
        o.study,
        o.seriesIndex,
        o.patientStudy,
        o.patientDoc,
        ...o.displaySets,
        ...o.instanceMaps,
        ...o.seriesIdentities,
      ]);
      return { files: all.length, bytes: all.reduce((s, t) => s + t.length, 0) };
    },
    parse() {
      window.parsed = window.texts.map(o => ({
        view: JSON.parse(o.view),
        study: JSON.parse(o.study),
        seriesIndex: JSON.parse(o.seriesIndex),
        patientStudy: JSON.parse(o.patientStudy),
        patientDoc: JSON.parse(o.patientDoc),
        displaySets: o.displaySets.map(t => JSON.parse(t)),
        instanceMaps: o.instanceMaps.map(t => JSON.parse(t)),
        seriesIdentities: Object.fromEntries(
          o.identities.map((id, k) => [id, JSON.parse(o.seriesIdentities[k])])
        ),
      }));
      delete window.texts;
      return {};
    },
    ready() {
      let objects = 0;
      window.ready = window.parsed.flatMap(st =>
        st.view.map((d, k) => {
          const ds = st.displaySets[k];
          const im = st.instanceMaps[k];
          const sid =
            st.seriesIdentities[st.seriesIndex.find(x => x.series === d.series)?.identity];
          const reader = bench.frameReader(ds, im, sid, st.study, st.patientStudy, st.patientDoc);
          const frames = [];
          for (let i = 0; i < reader.length; i++) frames.push(reader.frame(i));
          objects += frames.length;
          return frames;
        })
      );
      delete window.parsed;
      const all = window.ready.flat();
      // A viewer pass: read the attributes that a viewer uses to sort and lay out each frame.
      const READ = [
        'SOPInstanceUID',
        'InstanceNumber',
        'Rows',
        'Columns',
        'ImagePositionPatient',
        'ImageOrientationPatient',
        'PixelSpacing',
      ];
      let present = 0;
      for (const frame of all) for (const key of READ) if (frame[key] !== undefined) present++;
      return { objects, keys: present };
    },
  },
  single: {
    async fetch(roots) {
      const text = u => fetch(u).then(r => r.text());
      // Round 1: the series query. Round 2: the study, the patient and each display set, in parallel.
      const out = await Promise.all(
        roots.map(async root => {
          const queryText = await text(root + 'series.json.gz');
          const query = JSON.parse(queryText);
          const link = h => new URL(h, location.origin + root).pathname + '.gz';
          const hrefs = query.series.flatMap(s => s.displaySets.map(d => d.href));
          const [study, patient, ...displaySets] = await Promise.all(
            [query._links.study, query._links.patient, ...hrefs].map(h => text(link(h)))
          );
          return { query, queryText, study, patient, displaySets };
        })
      );
      window.texts = out;
      const all = out.flatMap(o => [o.queryText, o.study, o.patient, ...o.displaySets]);
      return { files: all.length, bytes: all.reduce((s, t) => s + t.length, 0) };
    },
    parse() {
      // The series query was parsed in the fetch step, because the fetch needs its links.
      window.parsed = window.texts.map(o => ({
        query: o.query,
        study: JSON.parse(o.study),
        patient: JSON.parse(o.patient),
        displaySets: o.displaySets.map(t => JSON.parse(t)),
      }));
      delete window.texts;
      return {};
    },
    ready() {
      let objects = 0;
      const pairs = st => st.query.series.flatMap(s => s.displaySets.map(() => s));
      window.ready = window.parsed.flatMap(st =>
        pairs(st).map((s, k) => {
          const reader = bench.frameReader(st.displaySets[k], s.document, st.study, st.patient);
          const frames = [];
          for (let i = 0; i < reader.length; i++) frames.push(reader.frame(i));
          objects += frames.length;
          return frames;
        })
      );
      delete window.parsed;
      const all = window.ready.flat();
      const READ = [
        'SOPInstanceUID',
        'InstanceNumber',
        'Rows',
        'Columns',
        'ImagePositionPatient',
        'ImageOrientationPatient',
        'PixelSpacing',
      ];
      let present = 0;
      for (const frame of all) for (const key of READ) if (frame[key] !== undefined) present++;
      return { objects, keys: present };
    },
  },
};

async function heap(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  return (await cdp.send('Runtime.getHeapUsage')).usedSize;
}

async function runOnce(browser, port, kind, arg) {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => window.bench);
  const base = await heap(cdp);
  const r = { kind };
  for (const step of ['fetch', 'parse', 'ready']) {
    // Drop the method name: a function named `fetch` would call itself, not window.fetch.
    const fn = STEPS[kind][step]
      .toString()
      .replace(/^async\s+/, '')
      .replace(/^\w+/, '');
    const isAsync = STEPS[kind][step].constructor.name === 'AsyncFunction';
    const t = await page.evaluate(
      async ([src, a, isAsync]) => {
        const f = new Function('return ' + (isAsync ? 'async function ' : 'function ') + src)();
        const t0 = performance.now();
        const out = await f(a);
        return { ...out, ms: performance.now() - t0 };
      },
      [fn, arg, isAsync]
    );
    Object.assign(r, { [`${step}Ms`]: t.ms }, t);
    delete r.ms;
    if (step !== 'fetch') r[`${step}Heap`] = (await heap(cdp)) - base;
  }
  await page.close();
  return r;
}

const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

(async () => {
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ['--js-flags=--expose-gc'],
  });
  const names = only.length
    ? only
    : fs.readdirSync(ROOT).filter(n => fs.existsSync(path.join(ROOT, n, 'fed/identity')));
  const rows = [];
  for (const name of names) {
    const m = manifest(name);
    for (const kind of ['dicomweb', 'federated', 'single']) {
      const runs = [];
      for (let k = 0; k < RUNS; k++) runs.push(await runOnce(browser, port, kind, m[kind]));
      const row = { name, ...runs[0] };
      for (const key of ['fetchMs', 'parseMs', 'readyMs', 'parseHeap', 'readyHeap'])
        row[key] = median(runs.map(x => x[key]));
      row.totalMs = row.fetchMs + row.parseMs + row.readyMs;
      rows.push(row);
      console.error(JSON.stringify(row));
    }
  }
  fs.writeFileSync(path.join(ROOT, 'results.json'), JSON.stringify(rows, null, 1));
  await browser.close();
  server.close();
})();
