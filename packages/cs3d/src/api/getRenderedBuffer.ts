import { createCanvas } from 'canvas';
import { utilities, setCanvasCreator } from '@cornerstonejs/core';

import canvasImageToBuffer from '../adapters/canvasImageToBuffer';
import createImage from '../image/createImage';

function getValue(metadata, tag) {
  const value = metadata[tag];

  if (!value || !value.Value) {
    return;
  }
  return value.Value[0];
}
/**
 * It gets through callback call the rendered image into canvas.
 * It simulates rendering of decodedPixel data into server side (fake) canvas.
 * Once that is completed doneCallback is called (in case of failure/success)
 *
 * @param {*} transferSyntaxUid
 * @param {*} decodedPixelData data to be rendered on canvas
 * @param {*} metadata
 * @param {*} doneCallback Callback method that is invoked once image is rendered
 * @param {*} options The JPEG `width`, `height` and `quality`, and an optional `displayedArea`
 *   (`tlhc`, `brhc`, counted from 1): the source region that is rendered and scaled to the
 *   JPEG size, with `renderToImageDataCPU`, because `renderToCanvasCPU` ignores the region
 */
export async function getRenderedBuffer(
  transferSyntaxUid,
  decodedPixelData,
  metadata,
  doneCallback,
  options: Record<string, any> = { quality: 0.3, width: 0, height: 0 }
) {
  try {
    setCanvasCreator(createCanvas);
    const rows = getValue(metadata, '00280010');
    const columns = getValue(metadata, '00280011');
    const quality = options?.quality || 1;
    const width = options.width || rows || 256;
    const height = options.height || columns || 256;
    const canvas = createCanvas(rows, columns) as unknown as HTMLCanvasElement;
    const canvasDest = createCanvas(
      parseFloat(width),
      parseFloat(height)
    ) as unknown as HTMLCanvasElement;

    // try {
    const imageObj = createImage(transferSyntaxUid, decodedPixelData, metadata, canvas);

    if (options.displayedArea) {
      const viewport = { displayedArea: options.displayedArea };
      const region = utilities.renderToImageDataCPU(imageObj, { viewport });
      const regionCanvas = createCanvas(region.width, region.height);
      const context = regionCanvas.getContext('2d');
      const imageData = context.createImageData(region.width, region.height);
      imageData.data.set(region.data);
      context.putImageData(imageData, 0, 0);
      const { width: destWidth, height: destHeight } = canvasDest;
      const image = regionCanvas as unknown as HTMLCanvasElement;
      canvasDest.getContext('2d').drawImage(image, 0, 0, destWidth, destHeight);
    } else {
      await utilities.renderToCanvasCPU(canvasDest, imageObj);
    }

    const buffer = canvasImageToBuffer(canvasDest, 'image/jpeg', quality);
    await doneCallback?.(buffer, canvasDest);
  } catch (e) {
    console.warn('Unable to create rendered (thumbnail) because:', e);
  }
}
