import { handleHomeRelative, Tags } from '@radicalimaging/static-wado-util';
import {
  NON_IMAGE_MODALITIES,
  THUMBNAIL_OPTIONS,
  instanceImage,
  renderFrame,
  renderOptions,
  seriesImage,
} from '@radicalimaging/static-wado-util/render/index.mjs';
import { FileDicomWebReader, readPixelData } from '@radicalimaging/create-dicomweb';
import fs from 'fs';
import path from 'path';
import { getBuildJobManager } from '../../util/buildJobManager.mjs';
import {
  ensureSeriesLevel,
  ensureStudyLevel,
  handleBuildError,
} from './indexOnDemandController.mjs';

const JPEG = 'image/jpeg';

/**
 * The instance and frame to render (PRX-IMP-34, PRX-IMP-36), from the stored series metadata:
 * the requested frame, frame 1 of an instance, or the middle frame of the middle instance of a
 * series. A whole slide image uses the image of its pyramid.
 */
async function chooseImage(baseDir, { studyUID, seriesUID, instanceUID, frame }) {
  const reader = new FileDicomWebReader(baseDir);
  const series = await reader.readJsonFile(reader.getSeriesPath(studyUID, seriesUID), 'metadata');
  if (!series?.length) {
    return undefined;
  }
  // shortcut: a video gives 404 because its decode fails; check isVideo of the proxy if needed.
  const isImage = item => !NON_IMAGE_MODALITIES.includes(Tags.getValue(item, Tags.Modality));
  if (!instanceUID) {
    const images = series.filter(isImage);
    return images.length ? seriesImage(images) : undefined;
  }
  const instance = series.find(item => Tags.getValue(item, Tags.SOPInstanceUID) === instanceUID);
  if (!instance || !isImage(instance)) {
    return undefined;
  }
  if (!frame) {
    return instanceImage(instance, series);
  }
  const count = Number(Tags.getValue(instance, Tags.NumberOfFrames)) || 1;
  return Number(frame) <= count ? { metadata: instance, frame: Number(frame) } : undefined;
}

/**
 * Makes a missing thumbnail or rendered resource (PRX-USR-4, PRX-USR-21) with the render rules
 * that the proxy uses (`@radicalimaging/static-wado-util/render`). An upload deletes the
 * thumbnails, and also the series and study files that the render reads (SQR-D5). Thus, with
 * builds on demand, this first builds those files in the build job manager: the series level
 * for an instance, and the study level for a series. A build error gives 503 or 500
 * (handleBuildError), as for a query.
 * - A thumbnail is stored at its path, and the next handler (thumbnailMap) serves it.
 * - A rendered resource is sent. A JPEG for a request with no query parameter is also stored at
 *   its path (PRX-IMP-37). The directory `rendered/` of an older layout goes to the next route.
 * @param {Object} options - Server params (dir, createIndexOnDemand, studyIndex, and the job limits)
 */
export default function createMissingThumbnail(options) {
  const { dir } = options;
  const baseDir = handleHomeRelative(dir);
  const createOnDemand = options.createIndexOnDemand !== false;

  return async (req, res, next) => {
    const fullPath = `${baseDir}${req.staticWadoPath}`;
    const isRendered = req.staticWadoPath.endsWith('/rendered');
    const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      next('route');
      return;
    }
    if (stat) {
      if (isRendered) {
        res.setHeader('content-type', JPEG);
        res.sendFile(path.resolve(fullPath));
        return;
      }
      next();
      return;
    }

    const { studyUID, seriesUID, instanceUID } = req.params;
    if (createOnDemand) {
      try {
        const jobOptions = { jobs: getBuildJobManager(options), studyIndex: options.studyIndex };
        if (instanceUID && seriesUID) {
          await ensureSeriesLevel(baseDir, studyUID, seriesUID, jobOptions);
        } else {
          await ensureStudyLevel(baseDir, studyUID, jobOptions);
        }
      } catch (err) {
        handleBuildError(err, res, next, 'thumbnail: failed to build the summary files');
        return;
      }
    }

    let image;
    try {
      const chosen = await chooseImage(baseDir, req.params);
      if (!chosen) {
        throw new Error('No such image');
      }
      const pixelData = await readPixelData(
        baseDir,
        studyUID,
        seriesUID,
        chosen.metadata,
        chosen.frame
      );
      image = await renderFrame({
        frame: new Uint8Array(pixelData.binaryData),
        transferSyntaxUid: pixelData.transferSyntaxUid,
        metadata: chosen.metadata,
        ...(isRendered
          ? { ...renderOptions(new URLSearchParams(req.query)), accept: req.header('accept') }
          : { ...THUMBNAIL_OPTIONS, accept: JPEG }),
      });
    } catch (e) {
      console.warn('Thumbnail generation failed:', e?.message || e);
      if (!res.headersSent) {
        res.status(404).json({ error: e?.message || 'Thumbnail not available' });
      }
      return;
    }
    const body = Buffer.from(image.body);
    if (image.contentType === JPEG && !(isRendered && Object.keys(req.query ?? {}).length)) {
      await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.promises.writeFile(fullPath, body);
    }
    if (!isRendered) {
      next();
      return;
    }
    res.setHeader('content-type', image.contentType);
    res.send(body);
  };
}
