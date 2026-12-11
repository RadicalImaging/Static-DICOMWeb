import fs from 'fs';
import { createRequire } from 'module';

// Not dicom-codec: dicom-codec 1.1.6 resolves codec-libjxl 1.1.1, and the store uses 1.2.0.
let encoderModule;

/**
 * Loads one libjxl WASM module. The shipped glue targets web and worker, so under node and bun
 * it needs the .wasm handed over as a buffer.
 * @param {string} name - 'encode' or 'decode'
 * @returns {Promise<Object>}
 */
export async function loadJpegXL(name) {
  const { default: create } = await import(`@cornerstonejs/codec-libjxl/${name}wasmjs`);
  const resolve = createRequire(import.meta.url).resolve;
  return create({
    wasmBinary: fs.readFileSync(resolve(`@cornerstonejs/codec-libjxl/${name}wasm`)),
  });
}

/**
 * Encodes an 8 or 16 bit image (samples interleaved) as a lossless, bare JPEG XL codestream.
 * @param {ArrayBufferView} pixels - width * height * componentCount samples
 * @param {Object} frameInfo - { width, height, bitsPerSample, componentCount }
 * @param {number} effort - libjxl effort 1..10
 * @returns {Promise<Uint8Array>} - A copy owned by the caller
 */
export async function encodeJpegXLLossless(pixels, frameInfo, effort) {
  encoderModule ??= loadJpegXL('encode');
  const codec = await encoderModule;
  const encoder = new codec.JpegXLEncoder();
  try {
    encoder
      .getDecodedBuffer({ ...frameInfo, isSigned: false })
      .set(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));
    encoder.setLossless(true);
    encoder.setEffort(effort);
    encoder.encode();
    return encoder.getEncodedBuffer().slice();
  } finally {
    encoder.delete();
  }
}
