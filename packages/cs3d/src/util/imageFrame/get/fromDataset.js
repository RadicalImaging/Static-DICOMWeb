const paletteColor = require('./paletteColor');

/** A palette descriptor as numbers: dcmjs can keep the `US|SS` value as InlineBinary */
const descriptor = value =>
  typeof value?.InlineBinary === 'string'
    ? [0, 2, 4].map(i => Buffer.from(value.InlineBinary, 'base64').readUInt16LE(i))
    : value;

/**
 * Get image frame from dataset
 *
 * @param {*} dataSet naturalized (by dcmjs) data set
 * @param {*} decodedPixelData
 * @returns image frame
 */
function fromDataset(dataSet, decodedPixelData) {
  const blueDescriptor = descriptor(dataSet.BluePaletteColorLookupTableDescriptor);
  const greenDescriptor = descriptor(dataSet.GreenPaletteColorLookupTableDescriptor);
  const redDescriptor = descriptor(dataSet.RedPaletteColorLookupTableDescriptor);
  const bluePaletteColorLookupTableData = paletteColor(
    dataSet.BluePaletteColorLookupTableData,
    blueDescriptor
  );
  const greenPaletteColorLookupTableData = paletteColor(
    dataSet.GreenPaletteColorLookupTableData,
    greenDescriptor
  );
  const redPaletteColorLookupTableData = paletteColor(
    dataSet.RedPaletteColorLookupTableData,
    redDescriptor
  );

  return {
    samplesPerPixel: dataSet.SamplesPerPixel,
    photometricInterpretation: dataSet.PhotometricInterpretation,
    planarConfiguration: dataSet.PlanarConfiguration,
    rows: dataSet.Rows,
    columns: dataSet.Columns,
    bitsAllocated: dataSet.BitsAllocated,
    bitsStored: dataSet.BitsStored,
    pixelRepresentation: dataSet.PixelRepresentation || 0, // 0 = unsigned,
    smallestPixelValue: dataSet.SmallestImagePixelValue,
    largestPixelValue: dataSet.LargestImagePixelValue,
    bluePaletteColorLookupTableData,
    bluePaletteColorLookupTableDescriptor: blueDescriptor,
    greenPaletteColorLookupTableData,
    greenPaletteColorLookupTableDescriptor: greenDescriptor,
    redPaletteColorLookupTableData,
    redPaletteColorLookupTableDescriptor: redDescriptor,
    pixelData: decodedPixelData,
  };
}

module.exports = fromDataset;
