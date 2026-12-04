/**
 * It converts pixel data type based on imageFrame properties, and keeps only the Bits Stored of
 * each 8-bit or 16-bit sample: the other bits are masked, or a signed sample is sign-extended
 * @param {*} imageFrame object containing frame properties and also pixelData (this param is mutate)
 */
export function pixelDataType(imageFrame) {
  const { bitsAllocated, bitsStored, pixelRepresentation } = imageFrame;
  if (bitsAllocated === 32) {
    imageFrame.pixelData = new Float32Array(imageFrame.pixelData);
    return;
  }
  const Type =
    bitsAllocated === 16
      ? pixelRepresentation
        ? Int16Array
        : Uint16Array
      : pixelRepresentation
        ? Int8Array
        : Uint8Array;
  imageFrame.pixelData = new Type(imageFrame.pixelData);
  if (bitsStored > 0 && bitsStored < bitsAllocated) {
    const shift = 32 - bitsStored;
    const data = imageFrame.pixelData;
    for (let i = 0; i < data.length; i++) {
      data[i] = pixelRepresentation ? (data[i] << shift) >> shift : data[i] & (2 ** bitsStored - 1);
    }
  }
}

export default pixelDataType;
