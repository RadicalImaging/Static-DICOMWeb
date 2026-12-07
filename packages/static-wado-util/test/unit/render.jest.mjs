import { decodeFrame, encodeFrame, JPEG_BASELINE } from '@dcmjs-org/commands/pixel';
import { renderFrame, renderOptions, seriesImage } from '../../lib/render/index.mjs';
import { jpegSize } from '../renderFixtures.mjs';

const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const JPEG_LS_LOSSLESS = '1.2.840.10008.1.2.4.80';
const value = (vr, ...v) => ({ vr, Value: v });
const level = (sop, columns, rows, frames, extra = {}) => ({
  '00080008': value('CS', 'ORIGINAL', 'PRIMARY', 'VOLUME', 'NONE'),
  '00080016': value('UI', '1.2.840.10008.5.1.4.1.1.77.1.6'),
  '00080018': value('UI', sop),
  '00080019': value('UI', '1.2.3.100'),
  '00200052': value('UI', '1.2.3.200'),
  '00209311': value('CS', 'TILED_FULL'),
  '00280002': value('US', 3),
  '00280004': value('CS', 'RGB'),
  '00280008': value('IS', frames),
  '00280010': value('US', 64),
  '00280011': value('US', 64),
  '00280100': value('US', 8),
  '00280101': value('US', 8),
  '00280103': value('US', 0),
  '00480006': value('UL', columns),
  '00480007': value('UL', rows),
  ...extra,
});
const tile = rgb => ({
  body: Uint8Array.from({ length: 64 * 64 * 3 }, (_, i) => rgb[i % 3]),
  transferSyntaxUid: EXPLICIT_LE,
});

// API contract: PRX-IMP-34, a pyramid with no THUMBNAIL instance uses the tiles of its smallest
// level, and never a LABEL instance
describe('the image of a whole slide series with no THUMBNAIL instance', () => {
  it('composes the TILED_FULL tiles of the smallest level', async () => {
    const label = {
      ...level('1.3', 64, 64, 1),
      '00080008': value('CS', 'ORIGINAL', 'PRIMARY', 'LABEL', 'NONE'),
    };
    const small = level('1.2', 96, 64, 2);
    const image = seriesImage([level('1.1', 1024, 1024, 256), small, label]);
    expect(image).toEqual({ metadata: small, frames: [1, 2] });

    // The second tile holds only 32 columns of the 96 x 64 matrix
    const { body } = await renderFrame({
      frames: [tile([250, 0, 0]), tile([0, 0, 250])],
      metadata: small,
    });
    const info = { rows: 64, columns: 96, samplesPerPixel: 3, bitsAllocated: 8 };
    const pixels = await decodeFrame(body, info, JPEG_BASELINE);
    const at = x => Array.from(pixels.subarray((32 * 96 + x) * 3, (32 * 96 + x) * 3 + 3));
    expect([at(10)[0] > 200, at(90)[2] > 200]).toEqual([true, true]);
  });
});

// User behaviour: PRX-IMP-35, a YBR_FULL frame that the decoder keeps as YBR shows its colours
it('renders a YBR_FULL frame in JPEG-LS as RGB', async () => {
  const info = { rows: 64, columns: 64, samplesPerPixel: 3, bitsAllocated: 8 };
  const metadata = { ...level('1.4', 64, 64, 1), '00280004': value('CS', 'YBR_FULL') };
  // Pure red in YBR_FULL
  const red = Uint8Array.from({ length: 64 * 64 * 3 }, (_, i) => [76, 85, 255][i % 3]);
  const body = await encodeFrame(red, { ...info, photometric: 'YBR_FULL' }, JPEG_LS_LOSSLESS);
  const rendered = await renderFrame({
    frames: [{ body, transferSyntaxUid: JPEG_LS_LOSSLESS }],
    metadata,
  });
  const pixel = (await decodeFrame(rendered.body, info, JPEG_BASELINE)).subarray(0, 3);
  expect([pixel[0] > 200, pixel[1] < 50, pixel[2] < 50]).toEqual([true, true, true]);
});

// API contract: PRX-IMP-35, the PS3.18 source region maps to the cs3d displayedArea
it('maps the source region sx,sy,sw,sh to displayedArea', () => {
  const { viewport } = renderOptions(new URLSearchParams('viewport=64,64,10,20,32,40'));
  expect(viewport.displayedArea).toEqual({ tlhc: { x: 11, y: 21 }, brhc: { x: 42, y: 60 } });
});

// API contract: PRX-IMP-35, only Bits Stored counts, also for 32 bits, and a 32-bit range renders
it('renders a ramp with bits over Bits Stored, and a 32-bit ramp', async () => {
  const ramp = async (Type, sample, bits, stored) => {
    const metadata = {
      ...level('1.6', 64, 64, 1),
      '00280002': value('US', 1),
      '00280004': value('CS', 'MONOCHROME2'),
      '00280100': value('US', bits),
      '00280101': value('US', stored),
    };
    const samples = Type.from({ length: 64 * 64 }, (_, i) => sample(i % 64));
    const { body } = await renderFrame({
      frames: [{ body: new Uint8Array(samples.buffer), transferSyntaxUid: EXPLICIT_LE }],
      metadata,
    });
    const info = { rows: 64, columns: 64, samplesPerPixel: 1, bitsAllocated: 8 };
    const pixels = await decodeFrame(body, info, JPEG_BASELINE);
    return [pixels[0] < 8, pixels[63] > 247];
  };
  // Bit 15 (for example an overlay) is set on the left half of a 12-bit ramp
  const overlay = x => (x * 65) | (x < 32 ? 0x8000 : 0);
  expect(await ramp(Uint16Array, overlay, 16, 12)).toEqual([true, true]);
  expect(await ramp(Uint32Array, x => x * 16000000, 32, 32)).toEqual([true, true]);
  const overlay32 = x => (x * 260000 + (x < 32 ? 0x80000000 : 0)) >>> 0;
  expect(await ramp(Uint32Array, overlay32, 32, 24)).toEqual([true, true]);
});

// API contract: PRX-IMP-35, each side of 32 or more of the fitted image stays at 32 or more, so
// the JPEG encoder does not fail on a noisy non-square image
it('keeps each side of a fitted noisy image at 32 or more', async () => {
  const metadata = {
    ...level('1.5', 64, 80, 1),
    '00280002': value('US', 1),
    '00280004': value('CS', 'MONOCHROME2'),
    '00280010': value('US', 80),
  };
  const noise = Uint8Array.from(
    { length: 64 * 80 },
    (_, i) => (i * 7919 + (i >> 3) * 104729) % 256
  );
  const { body } = await renderFrame({
    frames: [{ body: noise, transferSyntaxUid: EXPLICIT_LE }],
    metadata,
    viewport: { width: 32, height: 32 },
  });
  expect(jpegSize(Buffer.from(body))).toEqual({ rows: 40, columns: 32 });
});
