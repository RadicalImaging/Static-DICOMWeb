// Shared fixtures of the rendered-resource tests of the proxy and the web server (PRX-IMP-33 to
// PRX-IMP-37): one series with an 8-bit JPEG baseline instance (rule a), a 12-bit native CT
// instance (rule c), and a whole slide VOLUME instance with its THUMBNAIL instance (rule b).
import { encodeFrame, JPEG_BASELINE } from '@dcmjs-org/commands/pixel';

export const STUDY = '1.2.3';
export const SERIES = '1.2.3.9';
export const SOP = {
  jpeg: '1.2.3.9.1',
  ct: '1.2.3.9.2',
  volume: '1.2.3.9.3',
  thumbnail: '1.2.3.9.4',
};
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const WSI = '1.2.840.10008.5.1.4.1.1.77.1.6';

const value = (vr, ...v) => ({ vr, Value: v });

function instance(sop, sopClass, syntax, { rows, columns, samples, photometric, bits, stored }) {
  return {
    '00020010': value('UI', syntax),
    '00080016': value('UI', sopClass),
    '00080018': value('UI', sop),
    '0020000D': value('UI', STUDY),
    '0020000E': value('UI', SERIES),
    '00280002': value('US', samples),
    '00280004': value('CS', photometric),
    '00280010': value('US', rows),
    '00280011': value('US', columns),
    '00280100': value('US', bits),
    '00280101': value('US', stored ?? bits),
    '00280103': value('US', 0),
  };
}

/** A JPEG baseline frame of a gradient. The codec fails for an image under about 32 x 32. */
async function jpeg(rows, columns, samples) {
  const pixels = Uint8Array.from({ length: rows * columns * samples }, (_, i) => i % 251);
  const info = {
    rows,
    columns,
    samplesPerPixel: samples,
    bitsAllocated: 8,
    pixelRepresentation: 0,
  };
  const photometric = samples === 1 ? 'MONOCHROME2' : 'RGB';
  const body = Buffer.from(await encodeFrame(pixels, { ...info, photometric }, JPEG_BASELINE));
  return { transferSyntaxUid: JPEG_BASELINE, contentType: 'image/jpeg', body };
}

/** The columns and rows of the SOF marker of a JPEG (the codec writes a progressive SOF2) */
export function jpegSize(body) {
  for (let i = 2; i + 8 < body.length; i += 2 + body.readUInt16BE(i + 2)) {
    if (body[i + 1] >= 0xc0 && body[i + 1] <= 0xc2) {
      return { rows: body.readUInt16BE(i + 5), columns: body.readUInt16BE(i + 7) };
    }
  }
  return undefined;
}

/**
 * @returns {Promise<{metadata: Object, frames: Object[]}[]>} The instances of the series, each
 *   with its metadata and its frames (`{transferSyntaxUid, contentType, body}`)
 */
export async function renderFixtures() {
  const wsiImage = (sop, type, frames, size) => ({
    ...instance(sop, WSI, JPEG_BASELINE, {
      rows: size,
      columns: size,
      samples: 3,
      photometric: 'YBR_FULL_422',
      bits: 8,
    }),
    '00080008': value('CS', ...type),
    '00080060': value('CS', 'SM'),
    '00080019': value('UI', '1.2.3.9.100'),
    '00280008': value('IS', frames),
  });
  // A ramp over the window 40 / 400: -160 HU at column 0 to 240 HU at column 63
  const ctPixels = Uint16Array.from(
    { length: 64 * 64 },
    (_, i) => 1024 - 160 + Math.round(((i % 64) * 400) / 63)
  );
  return [
    {
      metadata: {
        ...instance(SOP.jpeg, '1.2.840.10008.5.1.4.1.1.7', JPEG_BASELINE, {
          rows: 64,
          columns: 64,
          samples: 1,
          photometric: 'MONOCHROME2',
          bits: 8,
        }),
        '00080060': value('CS', 'OT'),
      },
      frames: [await jpeg(64, 64, 1)],
    },
    {
      metadata: {
        ...instance(SOP.ct, '1.2.840.10008.5.1.4.1.1.2', EXPLICIT_LE, {
          rows: 64,
          columns: 64,
          samples: 1,
          photometric: 'MONOCHROME2',
          bits: 16,
          stored: 12,
        }),
        '00080060': value('CS', 'CT'),
        '00281050': value('DS', 40),
        '00281051': value('DS', 400),
        '00281052': value('DS', -1024),
        '00281053': value('DS', 1),
      },
      frames: [
        {
          transferSyntaxUid: EXPLICIT_LE,
          contentType: 'application/octet-stream',
          body: Buffer.from(ctPixels.buffer),
        },
      ],
    },
    {
      metadata: wsiImage(SOP.volume, ['ORIGINAL', 'PRIMARY', 'VOLUME', 'NONE'], 2, 64),
      frames: [await jpeg(64, 64, 3), await jpeg(64, 64, 3)],
    },
    {
      metadata: wsiImage(SOP.thumbnail, ['DERIVED', 'PRIMARY', 'THUMBNAIL', 'RESAMPLED'], 1, 48),
      frames: [await jpeg(48, 48, 3)],
    },
  ];
}
