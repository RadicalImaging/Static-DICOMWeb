const fs = require('fs'),
  path = require('path'),
  zlib = require('zlib');
const ROOT = process.env.FEDBENCH;
const walk = d =>
  fs.existsSync(d)
    ? fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap(e => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]))
    : [];
const isMeta = p =>
  /metadata\.gz$|index\.json\.gz$|series-singleton\.json\.gz$/.test(p) &&
  !/\/(bulkdata|frames|thumbnail|rendered)\//.test(p);
const out = [];
for (const n of fs.readdirSync(ROOT).filter(n => fs.existsSync(`${ROOT}/${n}/fed`))) {
  const sets = {
    // What the client reads: the series query of each study and the series metadata.
    dicomwebSeries: walk(`${ROOT}/${n}/dicomweb`).filter(p =>
      /\/series\/[^/]+\/metadata\.gz$|\/studies\/[^/]+\/series\/index\.json\.gz$/.test(p)
    ),
    dicomwebAll: walk(`${ROOT}/${n}/dicomweb`).filter(isMeta),
    federatedPublic: [...walk(`${ROOT}/${n}/fed/content`), ...walk(`${ROOT}/${n}/fed/identity`)],
    // What the client reads: the series query, the study, the patient and the display sets.
    single: [
      ...walk(`${ROOT}/${n}/single/studies`),
      ...walk(`${ROOT}/${n}/single/patients`).filter(p => p.endsWith('/index.json.gz')),
    ],
  };
  const row = { name: n };
  for (const [k, files] of Object.entries(sets)) {
    const gzBufs = files.map(f => fs.readFileSync(f));
    let t = process.hrtime.bigint();
    const raw = gzBufs.map(b => zlib.gunzipSync(b));
    const unzipMs = Number(process.hrtime.bigint() - t) / 1e6;
    t = process.hrtime.bigint();
    raw.forEach(b => zlib.gzipSync(b));
    const zipMs = Number(process.hrtime.bigint() - t) / 1e6;
    row[k] = {
      files: files.length,
      gz: gzBufs.reduce((s, b) => s + b.length, 0),
      raw: raw.reduce((s, b) => s + b.length, 0),
      zipMs: +zipMs.toFixed(1),
      unzipMs: +unzipMs.toFixed(1),
    };
  }
  out.push(row);
}
fs.writeFileSync(`${ROOT}/gztime.json`, JSON.stringify(out, null, 1));
for (const r of out)
  console.log(
    r.name,
    JSON.stringify(r.dicomwebSeries),
    JSON.stringify(r.dicomwebAll),
    JSON.stringify(r.federatedPublic)
  );
