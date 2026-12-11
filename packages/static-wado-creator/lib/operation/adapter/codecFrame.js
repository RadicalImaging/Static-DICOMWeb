const dicomCodec = require('@cornerstonejs/dicom-codec');

dicomCodec.setConfig('verbose: false');

/** JPEG-LS lossless */
const JLS_LOSSLESS_TRANSFER_SYNTAX_UID = '1.2.840.10008.1.2.4.80';

/** High-Throughput JPEG 2000, lossless only */
const HTJ2K_LOSSLESS_TRANSFER_SYNTAX_UID = '1.2.840.10008.1.2.4.201';

/** High-Throughput JPEG 2000 with RPCL options, lossless only - what openjph writes */
const HTJ2K_LOSSLESS_RPCL_TRANSFER_SYNTAX_UID = '1.2.840.10008.1.2.4.202';

/** High-Throughput JPEG 2000, lossy allowed */
const HTJ2K_LOSSY_TRANSFER_SYNTAX_UID = '1.2.840.10008.1.2.4.203';

/**
 * Quantization step for the lossy HTJ2K encoding, matching what `transcode`'s `jhc-lossy`
 * destination asks openjph for. Smaller keeps more. It is not lossless: on CT it gave an RMSE of
 * 23.8 and a maximum error of 269 stored values.
 */
const HTJ2K_LOSSY_QUANTIZATION_STEP = 0.002;

/** Explicit VR Big Endian (retired) - stored pixel data is byte swapped */
const BIG_ENDIAN_TRANSFER_SYNTAX_UID = '1.2.840.10008.1.2.2';

/**
 * Transfer syntaxes whose frames hold native (unencapsulated) pixel data. Deflated explicit
 * VR is included because the deflate applies to the data set, not the frame: what lands in
 * the DICOMweb frame files is already inflated native pixel data.
 */
const UNCOMPRESSED_TRANSFER_SYNTAX_UIDS = Object.freeze([
  '1.2.840.10008.1.2', // Implicit VR Little Endian
  '1.2.840.10008.1.2.1', // Explicit VR Little Endian
  BIG_ENDIAN_TRANSFER_SYNTAX_UID,
  '1.2.840.10008.1.2.1.99', // Deflated Explicit VR Little Endian
]);

const UNCOMPRESSED_SET = new Set(UNCOMPRESSED_TRANSFER_SYNTAX_UIDS);

/**
 * Tells whether a transfer syntax carries native, uncompressed pixel data.
 * @param {string} transferSyntaxUid - Transfer Syntax UID
 * @returns {boolean}
 */
function isUncompressedTransferSyntax(transferSyntaxUid) {
  return UNCOMPRESSED_SET.has(transferSyntaxUid);
}

/**
 * Returns a byte view of a typed pixel array, which is the form the encoders want:
 * dicom-codec copies the caller's array into the encoder's decoded buffer with
 * `set()`, and that buffer is a byte buffer, so handing it 16 bit samples truncates
 * every one of them.
 * @param {ArrayBufferView} pixelArray - Typed pixel array
 * @returns {Uint8Array}
 */
function toPixelBytes(pixelArray) {
  if (pixelArray instanceof Uint8Array) {
    return pixelArray;
  }
  return new Uint8Array(pixelArray.buffer, pixelArray.byteOffset, pixelArray.byteLength);
}

/**
 * Swaps 16 bit samples in place, for big endian source data.
 * @param {Uint8Array} bytes - Pixel bytes to swap
 * @returns {Uint8Array} - The same array, swapped
 */
function swapBytes16(bytes) {
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const low = bytes[i];
    bytes[i] = bytes[i + 1];
    bytes[i + 1] = low;
  }
  return bytes;
}

/**
 * Decodes one frame to raw little-endian pixel bytes.
 *
 * Native transfer syntaxes are returned untouched (big endian is byte swapped into a copy);
 * everything else goes through the dicom-codec decoder for its transfer syntax.
 *
 * @param {Uint8Array|Buffer} frameBytes - The frame as stored (codestream, or native pixels)
 * @param {Object} imageInfo - { rows, columns, bitsAllocated, samplesPerPixel, signed, pixelRepresentation }
 * @param {string} transferSyntaxUid - Transfer Syntax UID of frameBytes
 * @returns {Promise<Uint8Array>} - Raw pixel bytes, little endian
 */
async function decodeFrameToBytes(frameBytes, imageInfo, transferSyntaxUid) {
  if (transferSyntaxUid === BIG_ENDIAN_TRANSFER_SYNTAX_UID) {
    const copy = Uint8Array.prototype.slice.call(frameBytes);
    return imageInfo.bitsAllocated === 16 ? swapBytes16(copy) : copy;
  }
  if (isUncompressedTransferSyntax(transferSyntaxUid)) {
    return frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
  }
  // dicom-codec copies a WASM result out of codec memory before it frees the codec
  const decoded = await dicomCodec.decode(frameBytes, imageInfo, transferSyntaxUid);
  const { imageFrame } = decoded;
  return imageFrame instanceof Uint8Array
    ? imageFrame
    : new Uint8Array(imageFrame.buffer, imageFrame.byteOffset, imageFrame.byteLength);
}

/**
 * Encoder settings that make each target transfer syntax encode the way its name promises.
 *
 * The encoders are told explicitly rather than trusted to default correctly: charls takes a
 * near-lossless delta and openjph takes a reversible flag with a quantization step, and neither
 * is implied by the transfer syntax the caller named.
 */
const DEFAULT_ENCODE_OPTIONS = {
  [JLS_LOSSLESS_TRANSFER_SYNTAX_UID]: { beforeEncode: encoder => encoder.setNearLossless(0) },
  [HTJ2K_LOSSLESS_TRANSFER_SYNTAX_UID]: { beforeEncode: encoder => encoder.setQuality(true, -1) },
  // Same reversible encode as `.201`. The two syntaxes differ in what they promise a reader
  // about progression order, not in how openjph encodes, but each one needs its own entry:
  // a transfer syntax that is missing here encodes with no `setQuality` call at all.
  [HTJ2K_LOSSLESS_RPCL_TRANSFER_SYNTAX_UID]: {
    beforeEncode: encoder => encoder.setQuality(true, -1),
  },
  [HTJ2K_LOSSY_TRANSFER_SYNTAX_UID]: {
    beforeEncode: encoder => encoder.setQuality(false, HTJ2K_LOSSY_QUANTIZATION_STEP),
  },
};

/**
 * Encodes raw pixel data to a codestream.
 *
 * With no options the transfer syntax picks the encoder settings - reversible for the lossless
 * syntaxes, the default quantization step for the lossy one; pass options to drive the encoder
 * yourself.
 *
 * @param {ArrayBufferView} pixelData - Raw pixels, typed array or byte view
 * @param {Object} imageInfo - { rows, columns, bitsAllocated, samplesPerPixel, signed, pixelRepresentation }
 * @param {string} transferSyntaxUid - Target Transfer Syntax UID
 * @param {Object} [options] - dicom-codec encode options, e.g. { beforeEncode }
 * @returns {Promise<Uint8Array>} - The encoded codestream
 */
async function encodeFrameFromPixelData(pixelData, imageInfo, transferSyntaxUid, options) {
  const encodeOptions = options ?? DEFAULT_ENCODE_OPTIONS[transferSyntaxUid] ?? {};

  const encoded = await dicomCodec.encode(
    toPixelBytes(pixelData),
    imageInfo,
    transferSyntaxUid,
    encodeOptions
  );
  return encoded.imageFrame;
}

module.exports = {
  JLS_LOSSLESS_TRANSFER_SYNTAX_UID,
  HTJ2K_LOSSLESS_TRANSFER_SYNTAX_UID,
  HTJ2K_LOSSLESS_RPCL_TRANSFER_SYNTAX_UID,
  HTJ2K_LOSSY_TRANSFER_SYNTAX_UID,
  HTJ2K_LOSSY_QUANTIZATION_STEP,
  UNCOMPRESSED_TRANSFER_SYNTAX_UIDS,
  isUncompressedTransferSyntax,
  toPixelBytes,
  decodeFrameToBytes,
  encodeFrameFromPixelData,
};
