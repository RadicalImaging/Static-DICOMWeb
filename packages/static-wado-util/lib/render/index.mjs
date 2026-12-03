import dcmjs from 'dcmjs';
import {
  decodeFrame,
  encodeFrame,
  transcodeFrame,
  imageInfoFromDict,
  photometricAfter,
  EXPLICIT_LITTLE_ENDIAN,
  JPEG_BASELINE,
  JPEG_XL,
  JPEG_XL_LOSSLESS,
  JPEG_XL_JPEG_RECOMPRESSION,
} from '@dcmjs-org/commands/pixel';
import { Tags } from '../dictionary/Tags.mjs';

// The rendered resources and thumbnails of the proxy and the web server (PRX-USR-21,
// PRX-IMP-33 to PRX-IMP-37). The caller reads the metadata and the frames from its own store.

const { getValue, getList } = Tags;
const { isVideoTransferSyntax } = dcmjs.constants;
const WSI = '1.2.840.10008.5.1.4.1.1.77.1.6';
/** The video SOP classes of `selectTargetSyntax` of dcmjs-commands, which does not export them */
const VIDEO_SOP_CLASSES = [
  '1.2.840.10008.5.1.4.1.1.77.1.1.1',
  '1.2.840.10008.5.1.4.1.1.77.1.2.1',
  '1.2.840.10008.5.1.4.1.1.77.1.4.1',
];
const JPEG = 'image/jpeg';
const JXL = 'image/jxl';
const JXL_SYNTAXES = [JPEG_XL_LOSSLESS, JPEG_XL_JPEG_RECOMPRESSION, JPEG_XL];
/** Photometric interpretations that a browser shows as they are, with 8-bit samples */
const SHOWN = /^(MONOCHROME2|RGB|YBR_.+)$/;
/** The most tiles, and the most pixels, of a pyramid level that a render composes (PRX-IMP-34) */
const TILE_LIMIT = 64;
const PIXEL_LIMIT = 16 * 1024 * 1024;
/** The smallest viewport: the JPEG encoder fails for an image under about 32 x 32 (PRX-IMP-33) */
const MIN_VIEWPORT = 32;
/**
 * The PS3.18 query parameters of a render, lower case; a key matches in any case. The edge
 * mapping (`RENDER_PARAMETERS` of static-wado-lambda `mapRequest.mjs`) has the same list.
 */
export const RENDER_PARAMETERS = ['viewport', 'window', 'quality'];

/** Modalities with no image to render: the OHIF `NON_IMAGE_MODALITIES`, with DOC and KO */
export const NON_IMAGE_MODALITIES = ['SEG', 'SR', 'DOC', 'PR', 'RTSTRUCT', 'RTPLAN', 'KO'];

/** The options of a thumbnail: a JPEG for a viewport of 256 x 256 pixels (PRX-USR-4) */
export const THUMBNAIL_OPTIONS = { viewport: { width: 256, height: 256 } };

const first = (metadata, tag) => [].concat(getValue(metadata, tag) ?? [])[0];
const frameCount = metadata => Number(getValue(metadata, Tags.NumberOfFrames)) || 1;
const imageType = metadata => getList(metadata, Tags.ImageType) || [];
const range = count => Array.from({ length: count }, (_, i) => i + 1);

/**
 * True for a video-capable instance (PRX-USR-16, PRX-IMP-18): a video SOP class, or a video
 * transfer syntax in (0008,3002) of the metadata.
 */
export const isVideo = metadata =>
  VIDEO_SOP_CLASSES.includes(getValue(metadata, Tags.SOPClassUID)) ||
  Boolean(isVideoTransferSyntax(getValue(metadata, Tags.AvailableTransferSyntaxUID)));

/** True for PALETTE COLOR, which the render does not apply (PRX-IMP-35) */
export const isPaletteColor = metadata =>
  getValue(metadata, Tags.PhotometricInterpretation) === 'PALETTE COLOR';

/** True for a whole slide image VOLUME instance with more than one frame (PRX-IMP-34) */
export const isWsiVolume = metadata =>
  getValue(metadata, Tags.SOPClassUID) === WSI &&
  imageType(metadata).includes('VOLUME') &&
  frameCount(metadata) > 1;

/** PyramidUID (0008,0019): the data dictionary of this package does not have it */
const PYRAMID_UID = '00080019';

function samePyramid(a, b) {
  const pyramid = getValue(a, PYRAMID_UID);
  if (pyramid) {
    return getValue(b, PYRAMID_UID) === pyramid;
  }
  return ['FrameOfReferenceUID', 'ContainerIdentifier'].every(
    name => getValue(a, Tags[name]) === getValue(b, Tags[name])
  );
}

const totalColumns = metadata =>
  Number(getValue(metadata, Tags.TotalPixelMatrixColumns)) || getValue(metadata, Tags.Columns);
const totalRows = metadata =>
  Number(getValue(metadata, Tags.TotalPixelMatrixRows)) || getValue(metadata, Tags.Rows);
const tileCount = metadata =>
  Math.ceil(totalColumns(metadata) / getValue(metadata, Tags.Columns)) *
  Math.ceil(totalRows(metadata) / getValue(metadata, Tags.Rows));

/**
 * The frames of a pyramid level: all of its tiles for TILED_FULL with at most TILE_LIMIT
 * tiles and PIXEL_LIMIT pixels, else frame 1 (PRX-IMP-34).
 */
function levelFrames(level) {
  const tiles = tileCount(level);
  const full = getValue(level, Tags.DimensionOrganizationType) === 'TILED_FULL';
  const small = tiles <= TILE_LIMIT && totalColumns(level) * totalRows(level) <= PIXEL_LIMIT;
  return full && small && tiles > 1 && tiles <= frameCount(level) ? range(tiles) : [1];
}

/**
 * The image of a whole slide pyramid (PRX-IMP-34): frame 1 of the THUMBNAIL instance of the
 * pyramid of `volume`, else the tiles of the level of the pyramid with the fewest pixels.
 * @param {Object} volume - The metadata of a VOLUME instance
 * @param {Object[]} series - The metadata of the instances of its series
 * @returns {{metadata: Object, frames: number[]}}
 */
export function wsiImage(volume, series) {
  const pyramid = series.filter(
    metadata => getValue(metadata, Tags.SOPClassUID) === WSI && samePyramid(volume, metadata)
  );
  const thumbnail = pyramid.find(
    metadata => imageType(metadata).includes('THUMBNAIL') && frameCount(metadata) === 1
  );
  if (thumbnail) {
    return { metadata: thumbnail, frames: [1] };
  }
  const area = metadata => totalColumns(metadata) * totalRows(metadata);
  const level = pyramid
    .filter(metadata => imageType(metadata).includes('VOLUME'))
    .reduce((low, metadata) => (area(metadata) < area(low) ? metadata : low), volume);
  return { metadata: level, frames: levelFrames(level) };
}

/**
 * The frames that represent an instance (PRX-IMP-34, PRX-IMP-36): frame 1, or the pyramid
 * image for a whole slide VOLUME instance.
 * @param {Object} instance - The instance metadata
 * @param {Object[]} [series] - The series metadata; needed only for a whole slide VOLUME instance
 * @returns {{metadata: Object, frames: number[]}}
 */
export function instanceImage(instance, series) {
  return isWsiVolume(instance) && series
    ? wsiImage(instance, series)
    : { metadata: instance, frames: [1] };
}

/** True for an instance with an image to render: not video, not a non-image modality */
export const isImage = metadata =>
  !isVideo(metadata) && !NON_IMAGE_MODALITIES.includes(getValue(metadata, Tags.Modality));

/**
 * The frames that represent a series: the middle frame of the middle image instance, or the
 * pyramid image of a whole slide series (PRX-IMP-34). Video, the non-image modalities, and a
 * LABEL or OVERVIEW instance are never used.
 * @param {Object[]} series - The series metadata
 * @returns {{metadata: Object, frames: number[]}|undefined} undefined with no candidate
 */
export function seriesImage(series) {
  const images = series.filter(
    metadata =>
      isImage(metadata) &&
      !imageType(metadata).some(type => type === 'LABEL' || type === 'OVERVIEW')
  );
  const volume = images.find(isWsiVolume);
  if (volume) {
    return wsiImage(volume, images);
  }
  const metadata = images[Math.floor(images.length / 2)];
  return metadata && { metadata, frames: [Math.ceil(frameCount(metadata) / 2)] };
}

/** The value of a render parameter, with its key in any case */
const parameter = (query, name) =>
  [...(query?.entries() ?? [])].find(([key]) => key.toLowerCase() === name)?.[1];

/** True when the query has a PS3.18 render parameter (`viewport`, `window`, `quality`) */
export const hasRenderParameters = query =>
  RENDER_PARAMETERS.some(name => parameter(query, name) !== undefined);

/**
 * The series of a study in the order of a study thumbnail (D12): by SeriesNumber, with no
 * series of a non-image modality.
 * @param {Object[]} seriesList - The QIDO-RS series records of the study
 */
export function studySeriesOrder(seriesList) {
  const number = series => {
    const value = Number(getValue(series, Tags.SeriesNumber) ?? NaN);
    return Number.isNaN(value) ? Infinity : value;
  };
  return seriesList
    .filter(series => !NON_IMAGE_MODALITIES.includes(getValue(series, Tags.Modality)))
    .sort((a, b) => number(a) - number(b));
}

/**
 * The render options of the PS3.18 query parameters `viewport` (width and height, each at
 * least 32), `window` (center and width; the function is ignored) and `quality`.
 * shortcut: a 6-value `viewport` (a source region) gives 400; accept it when the render moves to
 * `renderToImageDataCPU` of cs3d, which crops to `viewport.displayedArea` (cornerstone3D#3195).
 * @param {URLSearchParams} [query]
 * @returns {Object|undefined} undefined for a malformed parameter (400)
 */
export function renderOptions(query) {
  const numbers = name =>
    parameter(query, name)
      ?.split(',')
      .map(v => (v === '' ? NaN : Number(v)));
  const viewport = numbers('viewport');
  const window = numbers('window');
  const quality = numbers('quality');
  const valid =
    (!viewport ||
      (viewport.length === 2 && viewport[0] >= MIN_VIEWPORT && viewport[1] >= MIN_VIEWPORT)) &&
    (!window || ([2, 3].includes(window.length) && Number.isFinite(window[0]) && window[1] > 0)) &&
    (!quality || (quality.length === 1 && quality[0] >= 1 && quality[0] <= 100));
  return valid
    ? {
        viewport: viewport && { width: viewport[0], height: viewport[1] },
        window: window && { center: window[0], width: window[1] },
        quality: quality?.[0],
      }
    : undefined;
}

/** The decoded samples as a typed array of their size and sign */
function typedSamples(bytes, { bitsAllocated, pixelRepresentation }) {
  const types = pixelRepresentation
    ? { 8: Int8Array, 16: Int16Array, 32: Int32Array }
    : { 8: Uint8Array, 16: Uint16Array, 32: Uint32Array };
  const Type = types[bitsAllocated];
  if (!Type) {
    throw new Error(`No render for Bits Allocated ${bitsAllocated}`);
  }
  const aligned =
    bytes.byteOffset % Type.BYTES_PER_ELEMENT ? Uint8Array.prototype.slice.call(bytes) : bytes;
  return new Type(aligned.buffer, aligned.byteOffset, aligned.byteLength / Type.BYTES_PER_ELEMENT);
}

/**
 * Decodes the frames as one image: one frame, or the TILED_FULL tiles of a pyramid level, in
 * row-major order, placed into the total pixel matrix (PRX-IMP-34). Each tile is placed as it
 * is decoded, so only one decoded tile is in memory.
 */
async function decodeImage(frames, info, metadata) {
  const decode = ({ body, transferSyntaxUid }) =>
    decodeFrame(body, info, transferSyntaxUid).then(bytes => typedSamples(bytes, info));
  if (frames.length === 1) {
    return { samples: await decode(frames[0]), columns: info.columns, rows: info.rows };
  }
  const columns = totalColumns(metadata);
  const rows = totalRows(metadata);
  const spp = info.samplesPerPixel;
  const across = Math.ceil(columns / info.columns);
  let samples;
  for (let i = 0; i < frames.length; i++) {
    const tile = await decode(frames[i]);
    samples ??= new tile.constructor(columns * rows * spp);
    const x = (i % across) * info.columns;
    const y = Math.floor(i / across) * info.rows;
    const width = Math.min(info.columns, columns - x) * spp;
    for (let row = 0; row < Math.min(info.rows, rows - y); row++) {
      const from = row * info.columns * spp;
      samples.set(tile.subarray(from, from + width), ((y + row) * columns + x) * spp);
    }
  }
  return { samples, columns, rows };
}

/**
 * Grayscale samples to 8 bits (PRX-IMP-35): Bits Stored, the modality rescale, the linear VOI
 * window (the request, else the first window of the metadata, else the range of the image), and
 * MONOCHROME1 inversion.
 * shortcut: no VOI LUT sequence, no pixel padding, and no per-frame functional groups; add
 * them when a client needs them (the web server renders with cs3d, which applies the first; neither
 * server applies pixel padding).
 */
function toGray(samples, metadata, info, bitsStored, window) {
  const shift = 32 - bitsStored;
  const stored =
    bitsStored >= info.bitsAllocated
      ? v => v
      : info.pixelRepresentation
        ? v => (v << shift) >> shift
        : v => v & (2 ** bitsStored - 1);
  const slope = Number(first(metadata, Tags.RescaleSlope)) || 1;
  const intercept = Number(first(metadata, Tags.RescaleIntercept)) || 0;
  const values = Float64Array.from(samples, v => stored(v) * slope + intercept);
  let center = window?.center ?? Number(first(metadata, Tags.WindowCenter));
  let width = window?.width ?? Number(first(metadata, Tags.WindowWidth));
  if (!(width > 0) || Number.isNaN(center)) {
    let min = Infinity;
    let max = -Infinity;
    for (const v of values) {
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    center = (min + max + 1) / 2;
    width = max - min + 1;
  }
  const scale = 255 / Math.max(width - 1, 1);
  const invert = info.photometric === 'MONOCHROME1';
  return Uint8ClampedArray.from(values, v => {
    const y = (v - (center - 0.5)) * scale + 127.5;
    return invert ? 255 - y : y;
  });
}

/** Colour samples to 8-bit RGB: YBR_FULL that the decoder keeps goes to RGB (PS3.3 C.7.6.3.1.2) */
function toRgb(samples, info, bitsStored, transferSyntaxUid) {
  const out = Uint8ClampedArray.from(samples, v => (bitsStored > 8 ? v >> (bitsStored - 8) : v));
  const decoded = photometricAfter({
    photometric: info.photometric,
    sourceUid: transferSyntaxUid,
    target: { uid: EXPLICIT_LITTLE_ENDIAN },
  });
  if (decoded !== 'YBR_FULL') {
    return out;
  }
  for (let i = 0; i < out.length; i += 3) {
    const [y, cb, cr] = [out[i], out[i + 1] - 128, out[i + 2] - 128];
    out[i] = y + 1.402 * cr;
    out[i + 1] = y - 0.344136 * cb - 0.714136 * cr;
    out[i + 2] = y + 1.772 * cb;
  }
  return out;
}

/** True when the image fits into the viewport, or when there is no viewport */
const fits = (columns, rows, viewport) =>
  !viewport || (columns <= viewport.width && rows <= viewport.height);

/**
 * The size of the image fitted into the viewport, with the aspect ratio (PRX-IMP-35). Never
 * enlarges. A side of 32 or more stays at 32 or more, because the JPEG encoder can fail under
 * that size: the image can thus be larger than the viewport in one direction.
 * @returns {{columns: number, rows: number, factor: number}} factor 1 when the image fits
 */
export function fitSize(columns, rows, viewport) {
  if (fits(columns, rows, viewport)) {
    return { columns, rows, factor: 1 };
  }
  const limit = side => (side >= MIN_VIEWPORT ? side / MIN_VIEWPORT : Infinity);
  const factor = Math.min(
    Math.max(columns / viewport.width, rows / viewport.height),
    limit(columns),
    limit(rows)
  );
  return {
    columns: Math.max(1, Math.round(columns / factor)),
    rows: Math.max(1, Math.round(rows / factor)),
    factor,
  };
}

/**
 * Fits the image into the viewport (`fitSize`).
 * shortcut: nearest sample; use `downsampleBox` of dcmjs-commands when `/pixel` exports it.
 */
function fit(data, columns, rows, spp, viewport) {
  const { columns: width, rows: height, factor } = fitSize(columns, rows, viewport);
  if (factor === 1) {
    return { data, columns, rows };
  }
  const out = new Uint8Array(width * height * spp);
  for (let y = 0; y < height; y++) {
    const from = Math.floor(y * factor) * columns;
    for (let x = 0; x < width; x++) {
      const source = (from + Math.floor(x * factor)) * spp;
      out.set(data.subarray(source, source + spp), (y * width + x) * spp);
    }
  }
  return { data: out, columns: width, rows: height };
}

/**
 * The stored image of rule a (PRX-IMP-33), with no render: the proxy and the web server use it.
 * - One JPEG baseline frame of 8-bit samples that a browser shows (MONOCHROME2, RGB, YBR_*),
 *   that fits into the viewport, is the stored bytes, unchanged.
 * - One JPEG XL frame of that kind is the stored bytes when `accept` names `image/jxl`; else
 *   JPEG XL JPEG recompression gives its JPEG baseline bytes back (a bitstream repack).
 * - A request with a `window` or a `quality` needs a render.
 * @param {Object} options - The options of `renderFrame`
 * @returns {Promise<{body: Uint8Array, contentType: string}|undefined>} undefined when the
 *   image needs a render (rule c)
 */
export async function storedImage({ frames, metadata, accept = '', viewport, window, quality }) {
  const info = imageInfoFromDict(metadata);
  const bitsStored = getValue(metadata, Tags.BitsStored) ?? info.bitsAllocated;
  const [{ body: frame, transferSyntaxUid }] = frames;
  const shown =
    frames.length === 1 &&
    !window &&
    !quality &&
    bitsStored <= 8 &&
    SHOWN.test(info.photometric) &&
    fits(info.columns, info.rows, viewport);
  if (shown && transferSyntaxUid === JPEG_BASELINE) {
    return { body: frame, contentType: JPEG };
  }
  if (shown && JXL_SYNTAXES.includes(transferSyntaxUid)) {
    if (accept.includes(JXL)) {
      return { body: frame, contentType: JXL };
    }
    if (transferSyntaxUid === JPEG_XL_JPEG_RECOMPRESSION) {
      const body = await transcodeFrame(frame, info, transferSyntaxUid, JPEG_BASELINE);
      return { body, contentType: JPEG };
    }
  }
  return undefined;
}

/**
 * The rendered image of one frame, or of the tiles of one pyramid level (PRX-IMP-33 to
 * PRX-IMP-35): the stored image of rule a, else the image decoded, windowed to 8 bits, fitted
 * into the viewport, and encoded as JPEG baseline (rule c, the render of the proxy).
 * @param {{frames: {body: Uint8Array, transferSyntaxUid: string}[], metadata: Object,
 *   accept?: string, viewport?: {width: number, height: number},
 *   window?: {center: number, width: number}, quality?: number}} options - `metadata`
 *   describes the stored frames; several frames are the TILED_FULL tiles of the metadata
 * @returns {Promise<{body: Uint8Array, contentType: string}>}
 */
export async function renderFrame(options) {
  const stored = await storedImage(options);
  if (stored) {
    return stored;
  }
  const { frames, metadata, viewport, window, quality } = options;
  const info = imageInfoFromDict(metadata);
  const bitsStored = getValue(metadata, Tags.BitsStored) ?? info.bitsAllocated;
  const [{ transferSyntaxUid }] = frames;
  const { samples, columns, rows } = await decodeImage(frames, info, metadata);
  const spp = info.samplesPerPixel;
  const pixels =
    spp === 1
      ? toGray(samples, metadata, info, bitsStored, window)
      : toRgb(samples, info, bitsStored, transferSyntaxUid);
  const image = fit(new Uint8Array(pixels.buffer), columns, rows, spp, viewport);
  const body = await encodeFrame(
    image.data,
    {
      rows: image.rows,
      columns: image.columns,
      bitsAllocated: 8,
      samplesPerPixel: spp,
      pixelRepresentation: 0,
      signed: false,
      photometric: spp === 1 ? 'MONOCHROME2' : 'RGB',
      planarConfiguration: 0,
    },
    JPEG_BASELINE,
    { quality }
  );
  return { body, contentType: JPEG };
}
