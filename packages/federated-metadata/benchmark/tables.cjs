// Prints the result tables of the benchmark report as markdown, from results.json and gztime.json.
// usage: node tables.cjs [dir]; dir defaults to ./results.
const path = require('path');
const DIR = process.argv[2] || path.join(__dirname, 'results');
const runs = require(path.resolve(DIR, 'results.json'));
const sizes = require(path.resolve(DIR, 'gztime.json'));

const ORDER = [
  'petct',
  'dwct',
  '4727',
  'skull',
  'prostatex',
  'us',
  'rtsegs',
  'ctrt',
  'enhanced',
  'perframe',
  'spect',
  'mammo',
  'mirax',
  'sm',
];
const MB = 1048576;
const run = (name, kind) => runs.find(r => r.name === name && r.kind === kind);
const size = name => sizes.find(s => s.name === name);
const frames = name => run(name, 'federated').objects;

const fmt = (v, digits) =>
  v
    .toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    .replace(/,/g, ' ');

/**
 * The difference cell: federated minus DICOMweb, lower is better. "About the same" when the change
 * is under 10 %, or under `small` in absolute value (25 ms, 50 KB, 1 file).
 */
function diff(dw, fed, unit, digits, small) {
  const d = fed - dw;
  const pct = dw ? (d / dw) * 100 : 0;
  const same = Math.abs(pct) < 10 || Math.abs(d) < small;
  const mark = same ? '⚪' : d < 0 ? '🟢' : '🔴';
  const sign = d > 0 ? '+' : d < 0 ? '−' : '';
  const p = Math.abs(pct);
  // One decimal when a rounded 0 % or 100 % would hide a real difference.
  const pd = p >= 99.95 && p < 100 ? 2 : (p >= 99.5 && p < 100) || (p > 0 && p < 0.5) ? 1 : 0;
  return `${mark} ${sign}${fmt(Math.abs(d), digits)} ${unit} (${sign}${fmt(p, pd)} %)`;
}

/** `get(name)` gives [DICOMweb, split, single]; each difference is against DICOMweb. */
function table(title, note, unit, digits, small, get) {
  const lines = [
    `### ${title}`,
    '',
    note,
    '',
    `| Study | Frames | DICOMweb (${unit}) | Split (${unit}) | Split − DICOMweb | Single (${unit}) | Single − DICOMweb |`,
    '| --- | ---: | ---: | ---: | --- | ---: | --- |',
  ];
  for (const name of ORDER) {
    const [dw, fed, one] = get(name);
    lines.push(
      `| ${name} | ${fmt(frames(name), 0)} | ${fmt(dw, digits)} | ${fmt(fed, digits)} | ${diff(dw, fed, unit, digits, small)} | ${fmt(one, digits)} | ${diff(dw, one, unit, digits, small)} |`
    );
  }
  return lines.join('\n') + '\n';
}

const out = [
  table(
    'Download size (gzipped)',
    'The bytes that a client downloads. DICOMweb: the series query and the series `metadata.gz`. Split: the `content/` and `identity/` files. Single: the series query, the study, the patient and the display-set files.',
    'KB',
    1,
    50,
    n => [
      size(n).dicomwebSeries.gz / 1024,
      size(n).federatedPublic.gz / 1024,
      size(n).single.gz / 1024,
    ]
  ),
  table('JSON size (uncompressed)', 'The JSON text that the client parses.', 'KB', 0, 50, n => [
    size(n).dicomwebSeries.raw / 1024,
    size(n).federatedPublic.raw / 1024,
    size(n).single.raw / 1024,
  ]),
  table(
    'Number of files',
    'The requests that a client makes. DICOMweb and single need two request rounds: the series query first. Split needs three: the study document, then the view and the series index, then the display sets.',
    'files',
    0,
    1,
    n => [run(n, 'dicomweb').files, run(n, 'federated').files, run(n, 'single').files]
  ),
  table(
    'Documents ready: fetch and parse',
    'Chrome, median of 3 runs. The fetch includes the gunzip by Chrome.',
    'ms',
    1,
    25,
    n => ['dicomweb', 'federated', 'single'].map(k => run(n, k).fetchMs + run(n, k).parseMs)
  ),
  table(
    'Viewer pass: get each frame and read 7 attributes',
    'Chrome, median of 3 runs. Starts from the parsed documents.',
    'ms',
    1,
    25,
    n => ['dicomweb', 'federated', 'single'].map(k => run(n, k).readyMs)
  ),
  table('Total: documents ready and viewer pass', 'Chrome, median of 3 runs.', 'ms', 1, 25, n =>
    ['dicomweb', 'federated', 'single'].map(k => run(n, k).totalMs)
  ),
  table(
    'Heap of the parsed documents',
    'Chrome JS heap after GC, over the empty page: the parsed JSON before the viewer pass.',
    'MB',
    2,
    50 / 1024,
    n => ['dicomweb', 'federated', 'single'].map(k => run(n, k).parseHeap / MB)
  ),
  table(
    'Heap with all frames',
    'Chrome JS heap after GC, over the empty page, after the viewer pass. The page keeps each frame: DICOMweb the naturalized instances and `frameDataset` views; federated the readers and the frame proxies.',
    'MB',
    2,
    50 / 1024,
    n => ['dicomweb', 'federated', 'single'].map(k => run(n, k).readyHeap / MB)
  ),
].join('\n');
process.stdout.write(out);
