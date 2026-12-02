import { DicomWebFetchError } from '@dcmjs-org/commands/dicomweb-fetch';
import { Tags } from '@radicalimaging/static-wado-util/dictionary/Tags.mjs';
import {
  THUMBNAIL_OPTIONS,
  hasRenderParameters,
  instanceImage,
  isImage,
  isPaletteColor,
  isWsiVolume,
  renderFrame,
  renderOptions,
  seriesImage,
  studySeriesOrder,
} from '@radicalimaging/static-wado-util/render/index.mjs';
import { errorResponse } from '../handle.mjs';
import { mapLimit } from '../mapLimit.mjs';
import { storedJson } from '../stores/decodedBody.mjs';
import { loadInstanceMetadata, storedFrame } from './frames.mjs';
import { instanceDir } from './instance.mjs';
import { seriesMetadata } from './metadata.mjs';

const JPEG = 'image/jpeg';
/** The frame requests of one render in parallel: the tiles of a pyramid level (PRX-IMP-34) */
const FRAME_LIMIT = 8;

/** The stored series metadata, from the metadata handler on a miss; undefined when unknown. */
async function loadSeriesMetadata(route, context) {
  const stored = await context.store.get(
    `studies/${route.studyUID}/series/${route.seriesUID}/metadata`
  );
  if (stored) {
    return storedJson(stored);
  }
  const response = await seriesMetadata(route, undefined, context);
  return response.ok ? storedJson(response) : undefined;
}

/**
 * The instance and frames to render (PRX-IMP-34, PRX-IMP-36): the requested frame; frame 1 of
 * an instance; the middle frame of the middle instance of a series. A whole slide image uses the
 * image of its pyramid.
 * @returns {Promise<{metadata: Object, frames: number[]}|undefined>} undefined when unknown
 */
async function chooseImage(route, context) {
  if (!route.sopUID) {
    const series = await loadSeriesMetadata(route, context);
    return series?.length ? seriesImage(series) : undefined;
  }
  const instance = await loadInstanceMetadata(route, context);
  if (!instance || route.frames) {
    return instance && { metadata: instance, frames: route.frames };
  }
  return instanceImage(
    instance,
    isWsiVolume(instance) ? await loadSeriesMetadata(route, context) : undefined
  );
}

/**
 * The rendered image of a route (PRX-IMP-33 to PRX-IMP-36), from the stored frames (the frames
 * handler fills a miss, FRAME_LIMIT in parallel).
 * shortcut: PALETTE COLOR renders its indices as gray (PRX-IMP-35); the answer has `noStore`.
 * @returns {Promise<{body: Uint8Array, contentType: string, noStore?: boolean}|undefined>}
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
  const rendered = await renderFrame({ frames, metadata: image.metadata, ...options });
  return { ...rendered, noStore: isPaletteColor(image.metadata) };
}

/**
 * The thumbnail of the first series, by SeriesNumber, that gives one. Non-image modalities are
 * not tried. A series that gives no thumbnail (video, an upstream 4xx other than 429, or a
 * render error) is skipped; an upstream 429 or 5xx ends the request.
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
      if (error instanceof DicomWebFetchError && (error.status >= 500 || error.status === 429)) {
        throw error;
      }
      console.warn('Study thumbnail: series skipped', seriesUID, error.message);
    }
  }
  return undefined;
}

/**
 * Stores a JPEG result at `key` (PRX-IMP-37), and answers it. The cache key of CloudFront has
 * no Accept header, so a JPEG XL answer (for an Accept with `image/jxl`) has `no-store`. A
 * PALETTE COLOR answer (`noStore`) also has `no-store`, until the render applies the palette.
 */
async function answer(image, key, context) {
  if (!image) {
    return errorResponse({ status: 404 });
  }
  const { body, contentType, noStore } = image;
  if (contentType !== JPEG || noStore) {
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
