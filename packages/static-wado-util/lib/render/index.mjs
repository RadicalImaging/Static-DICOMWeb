import {
  decodeFrame,
  encodeFrame,
  transcodeFrame,
  imageInfoFromDict,
  JPEG_BASELINE,
  JPEG_XL,
  JPEG_XL_LOSSLESS,
  JPEG_XL_JPEG_RECOMPRESSION,
} from '@dcmjs-org/commands/pixel';
import { Tags } from '../dictionary/Tags.mjs';

// The rendered resources and thumbnails of the proxy and the web server (PRX-USR-21,
// PRX-IMP-33 to PRX-IMP-37). The caller reads the metadata and the frame from its own store.

const { getValue, getList } = Tags;
const WSI = '1.2.840.10008.5.1.4.1.1.77.1.6';
const JPEG = 'image/jpeg';
const JXL = 'image/jxl';
const JXL_SYNTAXES = [JPEG_XL_LOSSLESS, JPEG_XL_JPEG_RECOMPRESSION, JPEG_XL];
/** Syntaxes that `decodeFrame` gives as the stored samples: YBR stays YBR */
const SAMPLE_SYNTAXES = [
  '1.2.840.10008.1.2',
  '1.2.840.10008.1.2.1',
  '1.2.840.10008.1.2.1.99',
  '1.2.840.10008.1.2.2',
  '1.2.840.10008.1.2.5',
  '1.2.840.10008.1.2.8.1',
];
/** Photometric interpretations that a browser shows as they are, with 8-bit samples */
const SHOWN = /^(MONOCHROME2|RGB|YBR_.+)$/;

/** Modalities with no image to render: the OHIF `NON_IMAGE_MODALITIES`, with DOC and KO */
export const NON_IMAGE_MODALITIES = ['SEG', 'SR', 'DOC', 'PR', 'RTSTRUCT', 'RTPLAN', 'KO'];

/** The options of a thumbnail: a JPEG for a viewport of 256 x 256 pixels (PRX-USR-4) */
export const THUMBNAIL_OPTIONS = { viewport: { width: 256, height: 256 } };

const first = (metadata, tag) => [].concat(getValue(metadata, tag) ?? [])[0];
const frameCount = metadata => Number(getValue(metadata, Tags.NumberOfFrames)) || 1;
const imageType = metadata => getList(metadata, Tags.ImageType) || [];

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

const area = metadata =>
  (Number(getValue(metadata, Tags.TotalPixelMatrixColumns)) || getValue(metadata, Tags.Columns)) *
  (Number(getValue(metadata, Tags.TotalPixelMatrixRows)) || getValue(metadata, Tags.Rows));

/**
 * The image of a whole slide pyramid (PRX-IMP-34): the THUMBNAIL instance of the pyramid of
 * `volume` (one frame), else the level of the pyramid with the fewest pixels.
 * @param {Object} volume - The metadata of a VOLUME instance
 * @param {Object[]} series - The metadata of the instances of its series
 */
export function wsiImage(volume, series) {
  const pyramid = series.filter(
    metadata => getValue(metadata, Tags.SOPClassUID) === WSI && samePyramid(volume, metadata)
  );
  return (
    pyramid.find(
      metadata => imageType(metadata).includes('THUMBNAIL') && frameCount(metadata) === 1
    ) ??
    pyramid
      .filter(metadata => imageType(metadata).includes('VOLUME'))
      .reduce((low, metadata) => (area(metadata) < area(low) ? metadata : low), volume)
  );
}

/**
 * The frame that represents an instance (PRX-IMP-34, PRX-IMP-36): frame 1, of the pyramid image
 * for a whole slide VOLUME instance.
 * @param {Object} instance - The instance metadata
 * @param {Object[]} [series] - The series metadata; needed only for a whole slide VOLUME instance
 * @returns {{metadata: Object, frame: number}}
 */
export function instanceImage(instance, series) {
  return {
    metadata: isWsiVolume(instance) && series ? wsiImage(instance, series) : instance,
    frame: 1,
  };
}

/**
 * The frame that represents a series: the middle frame of the middle instance, or the pyramid
 * image of a whole slide series (PRX-IMP-34).
 * @param {Object[]} series - The series metadata, not empty
 * @returns {{metadata: Object, frame: number}}
 */
export function seriesImage(series) {
  const volume = series.find(isWsiVolume);
  if (volume) {
    return { metadata: wsiImage(volume, series), frame: 1 };
  }
  const metadata = series[Math.floor(series.length / 2)];
  return { metadata, frame: Math.ceil(frameCount(metadata) / 2) };
}

/**
 * The render options of the PS3.18 query parameters `viewport` (width and height only),
 * `window` (center and width) and `quality`.
 * @param {URLSearchParams} [query]
 */
export function renderOptions(query) {
  const numbers = name => query?.get(name)?.split(',').map(Number);
  const [width, height] = numbers('viewport') ?? [];
  const [center, windowWidth] = numbers('window') ?? [];
  const [quality] = numbers('quality') ?? [];
  return {
    viewport: width > 0 && height > 0 ? { width, height } : undefined,
    window: windowWidth > 0 ? { center, width: windowWidth } : undefined,
    quality: quality >= 1 && quality <= 100 ? quality : undefined,
  };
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
 * Grayscale samples to 8 bits (PRX-IMP-35): Bits Stored, the modality rescale, the linear VOI
 * window (the request, else the first window of the metadata, else the range of the frame), and
 * MONOCHROME1 inversion.
 * shortcut: no VOI LUT sequence, no per-frame functional groups, and PALETTE COLOR shows its
 * indices; add them when a client needs them.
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

/** Colour samples to 8-bit RGB: YBR_FULL of stored samples to RGB (PS3.3 C.7.6.3.1.2) */
function toRgb(samples, info, bitsStored, transferSyntaxUid) {
  const out = Uint8ClampedArray.from(samples, v => (bitsStored > 8 ? v >> (bitsStored - 8) : v));
  if (!/^YBR_FULL/.test(info.photometric) || !SAMPLE_SYNTAXES.includes(transferSyntaxUid)) {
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

/**
 * Fits the image into the viewport, with the aspect ratio. Never enlarges.
 * shortcut: nearest sample; use `downsampleBox` of dcmjs-commands when `/pixel` exports it.
 */
function fit(data, columns, rows, spp, viewport) {
  const factor = viewport ? Math.max(columns / viewport.width, rows / viewport.height) : 1;
  if (factor <= 1) {
    return { data, columns, rows };
  }
  const width = Math.max(1, Math.round(columns / factor));
  const height = Math.max(1, Math.round(rows / factor));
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
 * The rendered image of one frame (PRX-IMP-33, PRX-IMP-35).
 * - A JPEG baseline frame of 8-bit samples that a browser shows (MONOCHROME2, RGB, YBR_*) is
 *   the stored bytes, unchanged.
 * - A JPEG XL frame of such samples is the stored bytes when `accept` names `image/jxl`; else
 *   JPEG XL JPEG recompression gives its JPEG baseline bytes back (a bitstream repack).
 * - Any other frame, and any request with a `window`, is decoded, windowed to 8 bits, fitted
 *   into the viewport, and encoded as JPEG baseline.
 * @param {{frame: Uint8Array, transferSyntaxUid: string, metadata: Object, accept?: string,
 *   viewport?: {width: number, height: number}, window?: {center: number, width: number},
 *   quality?: number}} options - `metadata` describes the stored frame
 * @returns {Promise<{body: Uint8Array, contentType: string}>}
 */
export async function renderFrame({
  frame,
  transferSyntaxUid,
  metadata,
  accept = '',
  viewport,
  window,
  quality,
}) {
  const info = imageInfoFromDict(metadata);
  const bitsStored = getValue(metadata, Tags.BitsStored) ?? info.bitsAllocated;
  const shown = !window && bitsStored <= 8 && SHOWN.test(info.photometric);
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
  const samples = typedSamples(await decodeFrame(frame, info, transferSyntaxUid), info);
  const spp = info.samplesPerPixel;
  const pixels =
    spp === 1
      ? toGray(samples, metadata, info, bitsStored, window)
      : toRgb(samples, info, bitsStored, transferSyntaxUid);
  const image = fit(new Uint8Array(pixels.buffer), info.columns, info.rows, spp, viewport);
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
