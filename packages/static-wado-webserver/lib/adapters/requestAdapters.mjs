const extensions = {
  'image/jphc': '.jhc',
  'image/jpeg': '.jpeg',
};

/** The content type of a DICOM JSON answer: a query answer or metadata */
export const DICOM_JSON = 'application/dicom+json; charset=utf-8';

/**
 * Maps QIDO queries for studies, series and instances to the index.json.gz file.
 */
export const qidoMap = (req, res, next) => {
  req.url = `${req.staticWadoPath}/index.json.gz`;
  res.setHeader('content-type', DICOM_JSON);
  next();
};

export const getDicomKey = (codeKey, lowerKey, query) => {
  for (const [key, value] of Object.entries(query)) {
    const keyToLower = key.toLowerCase();
    if (keyToLower === codeKey || keyToLower === lowerKey) {
      return value;
    }
  }
};

/**
 * Handles direct map for single studies - normally handled by a proxy controller,
 * but in the case there isn't one, this will handle it.
 */
export const studySingleMap = (req, res, next) => {
  const studyUID = getDicomKey('0020000d', 'studyinstanceuid', req.query);
  if (studyUID) {
    req.url = `${req.staticWadoPath}/index.json.gz`;
    res.setHeader('content-type', DICOM_JSON);
    next();
    return;
  }
  return qidoMap(req, res, next);
};

export const seriesSingleMap = (req, res, next) => {
  const seriesUID = getDicomKey('0020000e', 'seriesinstanceuid', req.query);
  if (seriesUID) {
    req.url = `${req.staticWadoPath}/${seriesUID}/series-singleton.json.gz`;
    res.setHeader('content-type', DICOM_JSON);
    next();
    return;
  }
  return qidoMap(req, res, next);
};

/**
 * Handles returning metadata as DICOM JSON, and other `.json` files (metadataTree.json) as
 * application/json, and uses the compression extension.
 */
export const otherJsonMap = (req, res, next) => {
  const json = req.staticWadoPath.endsWith('.json');
  res.setHeader('content-type', json ? 'application/json; charset=utf-8' : DICOM_JSON);
  req.url = `${req.staticWadoPath}.gz`;
  next();
};

/**
 * Handles returning thumbnail jpeg
 */
export const thumbnailMap = (req, res, next) => {
  if (res.headersSent) return;
  res.setHeader('content-type', 'image/jpeg');
  req.url = `${req.staticWadoPath}`;
  next();
};

/**
 * Handles returning multipart/related DICOM.
 * An earlier handler (part10Controller) may already have set a fuller
 * multipart/related type, including the boundary read from the stored file - without
 * which the body cannot be parsed - so an existing multipart type is left alone.
 */
export const dicomMap = (req, res, next) => {
  const existing = res.getHeader('content-type');
  if (!existing || !String(existing).startsWith('multipart/related')) {
    res.setHeader('content-type', 'multipart/related');
  }
  req.url = `${req.staticWadoPath}/index.mht.gz`;
  next();
};

export const frameIdMap = () =>
  // const { frameID, DatastoreID, DICOMStudyID } = req.query;
  // return frameID && DatastoreID && `/studies/htj2k/${DatastoreID}/${DICOMStudyID}/${frameID}.jhc`;
  null;

/**
 * Handles returning frames
 */
export const multipartMap = (req, res, next) => {
  const accept = req.header('accept') || '';
  const queryAccept = req.query.accept;
  const mappedFrame = frameIdMap(req);
  const extension = extensions[queryAccept || accept];
  if (mappedFrame) {
    res.setHeader('content-type', queryAccept || accept);
    req.url = mappedFrame;
  } else if (extension) {
    res.setHeader('content-type', queryAccept || accept);
    req.url = `${req.staticWadoPath}${extension}`;
  } else {
    res.setHeader('content-type', 'multipart/related');
  }
  next();
};

/** Handles returning index multipart maps - used to return raw binary data in a directory, eg .../frames */
export const multipartIndexMap = (req, res, next) => {
  res.setHeader('content-type', 'multipart/related');
  req.url = `${req.staticWadoPath}/index.mht.gz`;
  next();
};

export const htmlMap = (req, res, next) => {
  req.url = '/index.html';
  next();
};
