import { DicomWebFetchError } from '@dcmjs-org/commands/dicomweb-fetch';
import { Tags } from '@radicalimaging/static-wado-util/dictionary/Tags.mjs';
import { errorResponse } from '../handle.mjs';
import { findKey, onlyFilter, UID } from '../edge/mapRequest.mjs';
import { storeJson } from './storeJson.mjs';

const JSON_ACCEPT = 'application/dicom+json, application/json';
const SHORT_CACHE = 'max-age=60';
const STUDY_KEYS = ['0020000d', 'studyinstanceuid'];
const SERIES_KEYS = ['0020000e', 'seriesinstanceuid'];

/**
 * A search with no match (PRX-USR-6, D15): 200 with an empty list, a short cache time, and
 * not stored. The edge maps `studies?StudyInstanceUID=<x>` and `studies/<x>` to one key, and
 * `studies/<s>/series?SeriesInstanceUID=<x>` and `studies/<s>/series/<x>` to one key, so both
 * forms get this answer.
 */
const noMatch = () =>
  new Response('[]', {
    status: 200,
    headers: { 'Content-Type': 'application/dicom+json', 'Cache-Control': SHORT_CACHE },
  });

/**
 * An upstream search; an upstream 404 is a search with no match, as 204 is (D15). The log line
 * lets an operator see a wrong upstream URL, which also gives 404 for each search.
 */
const search = (context, path, query) =>
  context.upstream.search(path, query).catch(error => {
    if (error instanceof DicomWebFetchError && error.status === 404) {
      console.warn('Upstream 404, answered as no match', path, JSON.stringify(query ?? {}));
      return [];
    }
    throw error;
  });

/** The query in the shape of the edge mapping, for its `findKey` and `onlyFilter` (PRX-IMP-2) */
const edgeQuery = query => Object.fromEntries([...query].map(([key, value]) => [key, { value }]));

/** The records of a QIDO answer that have `uid` in `tag`; the stored index of a UID holds no other */
const withUID = (records, tag, uid) => records.filter(record => Tags.getValue(record, tag) === uid);

/** The exact UID of a query, or undefined: a single UID of the router pattern */
const exactUID = value => (value && UID.test(value) ? value : undefined);

/**
 * A query with no stored index form (Q19): the upstream answer with a short cache time,
 * not stored. With an allowlist, 403 (D10) unless the path names a study, which `handle` has
 * checked: only then the answer cannot name studies outside the allowlist.
 */
async function passThrough(route, request, context) {
  if (context.upstream.allow && !route.studyUID) {
    return errorResponse({ status: 403 });
  }
  const { pathname, search } = new URL(request.url);
  const path = pathname.slice(context.config.root.length + 1);
  const response = await context.upstream.request(`${path}${search}`, JSON_ACCEPT);
  if (response.status === 204) {
    return noMatch();
  }
  // Buffered, so that an upstream body that fails gives an error and not a cut 200.
  const body = await response.arrayBuffer();
  const type = response.headers.get('content-type');
  const headers = { 'Cache-Control': SHORT_CACHE };
  if (body.byteLength) {
    // A JSON search answer is DICOM JSON (PRX-USR-22); an upstream error throws before this
    const json = !type || /^application\/(dicom\+)?json\s*(;|$)/i.test(type);
    headers['Content-Type'] = json ? 'application/dicom+json' : type;
  }
  return new Response(body, { status: response.status, headers });
}

/**
 * Study query (PRX-USR-6). An exact StudyInstanceUID (`studies/<uid>`, or
 * `studies?StudyInstanceUID=<uid>`) with no other filter gets the upstream study record and
 * stores it as `studies/<uid>/index.json.gz`, the form that `create-dicomweb` writes. A
 * collection query gets 404 with no upstream request (PRX-USR-13): the edge maps a stored page,
 * so only a page that S3 does not hold, or a form that the edge does not map, comes here.
 * Other study queries pass through.
 */
export async function studyQuery(route, request, context) {
  const query = edgeQuery(route.query);
  const { collectionParameter } = context.config;
  if (collectionParameter && findKey(query, collectionParameter.toLowerCase())) {
    return errorResponse({ status: 404 });
  }
  const studyUID = route.studyUID || exactUID(findKey(query, ...STUDY_KEYS));
  if (!studyUID || !onlyFilter(query, STUDY_KEYS)) {
    return passThrough(route, request, context);
  }
  if (!(await context.upstream.isAllowed(studyUID))) {
    return errorResponse({ status: 403 });
  }
  const studies = withUID(
    await search(context, 'studies', { StudyInstanceUID: studyUID }),
    Tags.StudyInstanceUID,
    studyUID
  );
  if (!studies.length) {
    return noMatch();
  }
  return storeJson(context.store, [[`studies/${studyUID}/index.json.gz`, studies]]);
}

/**
 * The series list of a study (PRX-USR-6, D10): the upstream series records, stored as
 * `studies/<s>/series/index.json.gz`, the form that `create-dicomweb` writes.
 * shortcut: one upstream answer with no paging (the Google store gives 100 series by default);
 * page when a study has more series.
 */
async function seriesList(studyUID, context) {
  const series = await search(context, `studies/${studyUID}/series`);
  if (!series.length) {
    // The path names a study that does not exist (D15); short cache, so a later study shows
    const response = errorResponse({ status: 404 });
    response.headers.set('Cache-Control', SHORT_CACHE);
    return response;
  }
  return storeJson(context.store, [[`studies/${studyUID}/series/index.json.gz`, series]]);
}

/**
 * Series query (PRX-USR-6). `studies/<s>/series` with no filter is the series list of the
 * study. `studies/<s>/series/<x>`, or `studies/<s>/series?SeriesInstanceUID=<x>`, with no other
 * filter, gets the upstream series record and stores it as
 * `studies/<s>/series/<x>/series-singleton.json.gz`, the form that `create-dicomweb` writes.
 * Only the forms that the edge maps are stored (PRX-IMP-2, PRX-IMP-26); other series queries
 * pass through. `handle` has checked the study of the path against the allowlist (D10).
 */
export async function seriesQuery(route, request, context) {
  const query = edgeQuery(route.query);
  const { studyUID } = route;
  const seriesUID = route.seriesUID || exactUID(findKey(query, ...SERIES_KEYS));
  if (studyUID && !seriesUID && onlyFilter(query, [])) {
    return seriesList(studyUID, context);
  }
  if (!studyUID || !seriesUID || !onlyFilter(query, SERIES_KEYS)) {
    return passThrough(route, request, context);
  }
  const series = withUID(
    await search(context, `studies/${studyUID}/series`, { SeriesInstanceUID: seriesUID }),
    Tags.SeriesInstanceUID,
    seriesUID
  );
  if (!series.length) {
    return noMatch();
  }
  return storeJson(context.store, [
    [`studies/${studyUID}/series/${seriesUID}/series-singleton.json.gz`, series],
  ]);
}

/**
 * Instance query: always passes through. `create-dicomweb` writes no index file of one
 * instance, so the proxy has no stored form for an exact SOPInstanceUID.
 */
export function instanceQuery(route, request, context) {
  return passThrough(route, request, context);
}
