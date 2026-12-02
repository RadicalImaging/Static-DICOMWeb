import { DicomWebFetchError } from '@dcmjs-org/commands/dicomweb-fetch';
import { Tags } from '@radicalimaging/static-wado-util/dictionary/Tags.mjs';
import {
  NON_IMAGE_MODALITIES,
  THUMBNAIL_OPTIONS,
  instanceImage,
  isWsiVolume,
  renderFrame,
  renderOptions,
  seriesImage,
} from '@radicalimaging/static-wado-util/render/index.mjs';
import { errorResponse } from '../handle.mjs';
import { storedJson } from '../stores/decodedBody.mjs';
import { isVideo, loadInstanceMetadata, storedFrame } from './frames.mjs';
import { instanceDir } from './instance.mjs';
import { seriesMetadata } from './metadata.mjs';

const JPEG = 'image/jpeg';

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
 * The instance and frame to render (PRX-IMP-34, PRX-IMP-36): the requested frame; frame 1 of an
 * instance; the middle frame of the middle instance of a series. A whole slide image uses the
 * image of its pyramid.
 * @returns {Promise<{metadata: Object, frame: number}|undefined>} undefined when unknown
 */
async function chooseImage(route, context) {
  if (!route.sopUID) {
    const series = await loadSeriesMetadata(route, context);
    return series?.length ? seriesImage(series) : undefined;
  }
  const instance = await loadInstanceMetadata(route, context);
  if (!instance || route.frames) {
    return instance && { metadata: instance, frame: route.frames[0] };
  }
  return instanceImage(
    instance,
    isWsiVolume(instance) ? await loadSeriesMetadata(route, context) : undefined
  );
}

/**
 * The rendered image of a route (PRX-IMP-33 to PRX-IMP-36), from the stored frame (the frames
 * handler fills a miss).
 * @returns {Promise<{body: Uint8Array, contentType: string}|undefined>} undefined for an unknown
 *   instance or frame, a non-image modality, or a video
 */
async function renderImage(route, options, context) {
  const image = await chooseImage(route, context);
  if (
    !image ||
    NON_IMAGE_MODALITIES.includes(Tags.getValue(image.metadata, Tags.Modality)) ||
    isVideo(image.metadata) ||
    image.frame > (Number(Tags.getValue(image.metadata, Tags.NumberOfFrames)) || 1)
  ) {
    return undefined;
  }
  const sopUID = Tags.getValue(image.metadata, Tags.SOPInstanceUID);
  const found = await storedFrame({ ...route, sopUID }, image.frame, context);
  return (
    found &&
    renderFrame({
      frame: found.part.body,
      transferSyntaxUid: found.part.transferSyntaxUid,
      metadata: image.metadata,
      ...options,
    })
  );
}

/**
 * The thumbnail of the first series, by SeriesNumber, that gives one. Non-image modalities are
 * not tried. A series that gives no thumbnail (video, or an upstream 4xx other than 429) is
 * skipped; other upstream errors end the request.
 */
async function studyThumbnail(route, context) {
  const number = series => {
    const value = Number(Tags.getValue(series, Tags.SeriesNumber) ?? NaN);
    return Number.isNaN(value) ? Infinity : value;
  };
  const candidates = (await context.upstream.search(`studies/${route.studyUID}/series`))
    .filter(series => !NON_IMAGE_MODALITIES.includes(Tags.getValue(series, Tags.Modality)))
    .sort((a, b) => number(a) - number(b));
  for (const series of candidates) {
    const seriesUID = Tags.getValue(series, Tags.SeriesInstanceUID);
    try {
      const image = await renderImage(
        { studyUID: route.studyUID, seriesUID },
        THUMBNAIL_OPTIONS,
        context
      );
      if (image) {
        return image;
      }
    } catch (error) {
      const skip =
        error instanceof DicomWebFetchError && error.status < 500 && error.status !== 429;
      if (!skip) {
        throw error;
      }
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
 * from the stored frame, and stored at the `create-dicomweb thumbnail` key. A study uses the
 * first series that gives a thumbnail. A video instance, and a series or instance of a
 * non-image modality, give 404 with no frame request.
 */
export async function thumbnail(route, request, context) {
  const { studyUID, seriesUID, sopUID } = route;
  const image = seriesUID
    ? await renderImage(route, { ...THUMBNAIL_OPTIONS, accept: JPEG }, context)
    : await studyThumbnail(route, context);
  const dir = `studies/${studyUID}${seriesUID ? `/series/${seriesUID}` : ''}${
    sopUID ? `/instances/${sopUID}` : ''
  }`;
  return answer(image, `${dir}/thumbnail`, context);
}

/**
 * Rendered miss (PRX-USR-21): `instances/<sop>/rendered` and `.../frames/<n>/rendered`, with
 * the PS3.18 parameters `viewport`, `window` and `quality`. Only a JPEG answer to a request with
 * no query parameter is stored, at the path of the request (PRX-IMP-37).
 */
export async function rendered(route, request, context) {
  const image = await renderImage(
    route,
    { ...renderOptions(route.query), accept: request?.headers.get('accept') ?? '' },
    context
  );
  const key = route.query?.size
    ? undefined
    : `${instanceDir(route)}${route.frames ? `/frames/${route.frames[0]}` : ''}/rendered`;
  return answer(image, key, context);
}

export default thumbnail;
