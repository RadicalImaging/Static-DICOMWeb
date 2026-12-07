import { DicomWebFetchError } from '@dcmjs-org/commands/dicomweb-fetch';
import { Tags } from '@radicalimaging/static-wado-util/dictionary/Tags.mjs';
import {
  RenderError,
  THUMBNAIL_OPTIONS,
  hasRenderParameters,
  instanceImage,
  isImage,
  isWsiVolume,
  renderFrame,
  renderOptions,
  seriesImage,
  studySeriesOrder,
} from '@radicalimaging/static-wado-util/render/index.mjs';
import { unwrapMultipart } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { errorResponse } from '../handle.mjs';
import { mapLimit } from '../mapLimit.mjs';
import { route as parseRoute } from '../router.mjs';
import { decodedBody } from '../stores/decodedBody.mjs';
import { loadInstanceMetadata, storedFrame } from './frames.mjs';
import { bulkdata, instanceDir } from './instance.mjs';
import { loadSeriesMetadata } from './metadata.mjs';

const JPEG = 'image/jpeg';
/** The palette data of PALETTE COLOR: red, green, blue */
const PALETTE_DATA = ['00281201', '00281202', '00281203'];
/** The frame requests of one render in parallel: the tiles of a pyramid level (PRX-IMP-34) */
const FRAME_LIMIT = 8;

/**
 * The instance and frames to render (PRX-IMP-34, PRX-IMP-36): the requested frame; frame 1 of
 * an instance; the middle frame of the middle instance of a series. A whole slide image uses the
 * image of its pyramid.
 * @returns {Promise<{metadata: Object, frames: number[], dir: string}|undefined>} undefined
 *   when unknown; `dir` is the directory of the metadata document, the base of its BulkDataURI
 */
async function chooseImage(route, context) {
  const seriesDir = `studies/${route.studyUID}/series/${route.seriesUID}`;
  if (!route.sopUID) {
    const series = await loadSeriesMetadata(route, context);
    const image = series?.length && seriesImage(series);
    return image ? { ...image, dir: seriesDir } : undefined;
  }
  const instance = await loadInstanceMetadata(route, context);
  if (!instance || route.frames) {
    return instance && { metadata: instance, frames: route.frames, dir: instanceDir(route) };
  }
  const image = instanceImage(
    instance,
    isWsiVolume(instance) ? await loadSeriesMetadata(route, context) : undefined
  );
  return { ...image, dir: image.metadata === instance ? instanceDir(route) : seriesDir };
}

/** The bytes of a stored bulkdata key, from the bulkdata handler on a miss (D7) */
async function bulkdataBytes(key, context) {
  const hit = await context.store.get(key);
  let body = hit && decodedBody(hit);
  if (!hit) {
    const found = parseRoute(key);
    const response = found?.kind === 'bulkdata' && (await bulkdata(found, undefined, context));
    body = response?.ok && Buffer.from(await response.arrayBuffer());
  }
  return body && (unwrapMultipart(body)?.[0]?.body ?? body);
}

/**
 * A copy of the metadata with each palette data BulkDataURI replaced by InlineBinary, because
 * `createImage` of cs3d reads the palette only from InlineBinary (PRX-IMP-35). The proxy keeps
 * the BulkDataURI of an upstream that sends the palette as bulkdata. A palette that the proxy
 * cannot get stays a BulkDataURI, and the render fails.
 */
async function withInlinePalette(metadata, dir, context) {
  const copy = { ...metadata };
  for (const tag of PALETTE_DATA.filter(name => metadata[name]?.BulkDataURI)) {
    const key = new URL(metadata[tag].BulkDataURI, `http://host/${dir}/`).pathname.slice(1);
    const bytes = await bulkdataBytes(key, context);
    if (bytes) {
      copy[tag] = { vr: metadata[tag].vr, InlineBinary: Buffer.from(bytes).toString('base64') };
    }
  }
  return copy;
}

/**
 * The rendered image of a route (PRX-IMP-33 to PRX-IMP-36), from the stored frames (the frames
 * handler fills a miss, FRAME_LIMIT in parallel).
 * @returns {Promise<{body: Uint8Array, contentType: string}|undefined>}
 *   undefined for an unknown instance or frame, a non-image modality, or a video
 */
async function renderImage(route, options, context) {
  const image = await chooseImage(route, context);
  if (!image || !isImage(image.metadata)) {
    return undefined;
  }
  const count = Number(Tags.getValue(image.metadata, Tags.NumberOfFrames)) || 1;
  if (image.frames.some(n => n < 1 || n > count)) {
    return undefined;
  }
  const sopUID = Tags.getValue(image.metadata, Tags.SOPInstanceUID);
  const found = await mapLimit(image.frames, FRAME_LIMIT, frame =>
    storedFrame({ ...route, sopUID }, frame, context)
  );
  if (found.some(item => !item)) {
    return undefined;
  }
  const frames = found.map(item => item.part);
  const metadata = await withInlinePalette(image.metadata, image.dir, context);
  return renderFrame({ frames, metadata, ...options });
}

/** True for an error that skips a series: a render error, or an upstream 4xx other than 429 */
const skipsSeries = error =>
  error instanceof RenderError ||
  (error instanceof DicomWebFetchError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429);

/**
 * The thumbnail of the first series, by SeriesNumber, that gives one. Non-image modalities are
 * not tried. A series that gives no thumbnail (video, an upstream 4xx other than 429, or a
 * render error) is skipped; each other error (an upstream 429 or 5xx, a store or network
 * error) ends the request (PRX-IMP-9).
 */
async function studyThumbnail(route, options, context) {
  const candidates = studySeriesOrder(
    await context.upstream.search(`studies/${route.studyUID}/series`)
  );
  for (const series of candidates) {
    const seriesUID = Tags.getValue(series, Tags.SeriesInstanceUID);
    try {
      const image = await renderImage({ studyUID: route.studyUID, seriesUID }, options, context);
      if (image) {
        return image;
      }
    } catch (error) {
      if (!skipsSeries(error)) {
        throw error;
      }
      console.warn('Study thumbnail: series skipped', seriesUID, error.message);
    }
  }
  return undefined;
}

/**
 * Stores a JPEG result at `key` (PRX-IMP-37), and answers it. The cache key of CloudFront has
 * no Accept header, so a JPEG XL answer (for an Accept with `image/jxl`) has `no-store`.
 */
async function answer(image, key, context) {
  if (!image) {
    return errorResponse({ status: 404 });
  }
  const { body, contentType } = image;
  if (contentType !== JPEG) {
    return new Response(body, {
      headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' },
    });
  }
  if (key) {
    await context.store.put(key, body, { contentType });
  }
  return new Response(body, { headers: { 'Content-Type': contentType } });
}

/**
 * Thumbnail miss (PRX-USR-4, PRX-IMP-9): a JPEG for a viewport of 256 x 256, rendered locally
 * from the stored frames, and stored at the `create-dicomweb thumbnail` key. A study uses the
 * first series that gives a thumbnail. A video instance, and a series or instance of a
 * non-image modality, give 404 with no frame request. A request with render parameters (the
 * edge maps it to `thumbnail/parameters`) uses them, and is not stored.
 */
export async function thumbnail(route, request, context) {
  const { studyUID, seriesUID, sopUID } = route;
  const parameters = renderOptions(route.query);
  if (!parameters) {
    return errorResponse({ status: 400 });
  }
  const options = {
    ...parameters,
    viewport: parameters.viewport ?? THUMBNAIL_OPTIONS.viewport,
    accept: JPEG,
  };
  const image = seriesUID
    ? await renderImage(route, options, context)
    : await studyThumbnail(route, options, context);
  const dir = `studies/${studyUID}${seriesUID ? `/series/${seriesUID}` : ''}${
    sopUID ? `/instances/${sopUID}` : ''
  }`;
  return answer(image, !hasRenderParameters(route.query) && `${dir}/thumbnail`, context);
}

/**
 * Rendered miss (PRX-USR-21): `instances/<sop>/rendered` and `.../frames/<n>/rendered`, with
 * the PS3.18 parameters `viewport`, `window` and `quality`. Only a JPEG answer to a request with
 * no render parameter is stored, at the path of the request (PRX-IMP-37). The edge maps a
 * request with render parameters to `rendered/parameters`, a key that S3 never holds.
 */
export async function rendered(route, request, context) {
  const parameters = renderOptions(route.query);
  if (!parameters) {
    return errorResponse({ status: 400 });
  }
  const image = await renderImage(
    route,
    { ...parameters, accept: request?.headers.get('accept') ?? '' },
    context
  );
  const key =
    !hasRenderParameters(route.query) &&
    `${instanceDir(route)}${route.frames ? `/frames/${route.frames[0]}` : ''}/rendered`;
  return answer(image, key, context);
}

export default thumbnail;
