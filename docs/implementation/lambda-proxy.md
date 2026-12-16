# Implementation: Lambda DICOMweb proxy

Status: draft. The requirements wait for confirmation as a set. The code is in
`packages/static-wado-lambda`, which the pull request #162 (branch `feat/lambda-proxy-core`)
adds. Not implemented yet: `PRX-IMP-13`, `-14`, `-17`, `-19`, `-20`,
`-21`, and `-29`.

This document applies the user requirements of
[Lambda DICOMweb proxy](../specs/lambda-proxy.md) (`PRX-USR`) to the code. The specification
holds the user requirements, the scope, the releases, and the design decisions (Q1-Q35,
D1-D16). You can change an implementation requirement (`PRX-IMP`) freely when a better
approach appears. Record the change in this document.

## § Implementation requirements

Draft. Not yet confirmed as a set.

Topology:

- **PRX-IMP-1** CloudFront uses an origin group: S3 is the primary origin, and a Lambda
  function URL with response streaming is the failover origin on 403/404. Origins use OAC.
  On a hit CloudFront serves the S3 object, and the Lambda function does not run
  (`PRX-USR-1`). On a miss the client keeps the same URL, and the failover origin answers
  (`PRX-USR-2`).
- **PRX-IMP-2** A CloudFront Function normalizes the request (for example the Accept header)
  to a canonical S3 key name. The S3 key, the cache key, and the failover use that name. The
  CloudFront Function runs on every request, also on a hit. The proxy function uses the same
  filter rule (`onlyFilter` of the edge mapping) to decide whether a query has a stored index
  form (`PRX-USR-6`). A query with another filter goes to the upstream. `limit` and `offset`
  count as filters. A UID value matches the UID pattern of the router (`(?:\d+\.)*\d+`), so a
  list of UIDs, or a value such as `..`, has no stored index form.
- **PRX-IMP-3** (`PRX-USR-18`) One upstream per deployment, set in configuration, with
  pluggable auth: none (default, IDC public proxy), a bearer token from an environment variable
  (local server), or a bearer token from the `SecretString` of a Secrets Manager secret. On a
  401 the client reads the token again and repeats the request one time. The environment
  source cannot change its token. The proxy does no OAuth token exchange. For an upstream with
  short-lived tokens (for example the Google Healthcare store, about one hour), the operator
  runs a scheduled job that writes a new token to the secret before the old token expires.
- **PRX-IMP-4** One zip function (D9), `nodejs24.x`, with response streaming.
  `bin/build-lambda.mjs` bundles the function URL entry with esbuild. The zip also holds a
  `node_modules` with the packages that dcmjs-commands loads with a runtime `require` (dcmjs
  and the WASM codecs). No `canvas`, `jsdom`, `cs3d`, or `ffmpeg`. The local render of D16
  uses the same WASM codecs, so the zip gets no new package (`PRX-IMP-38`).

Miss handling:

- **PRX-IMP-5** On a miss the proxy fetches the requested resource from the upstream
  (`PRX-USR-2`), and only that resource. No background job fetches the rest of a series or
  study. A frame miss sends at most these upstream requests (`PRX-USR-7`): one for the
  instance metadata when S3 does not hold it (D5), one for the frame, and one more for the
  frame after a 406 or 500 (`PRX-IMP-24`). When the instance metadata request gives 500 or
  502 with no `Retry-After`, and S3 does not hold the series metadata, one series metadata
  request replaces the frame requests (`PRX-IMP-25`). A variant that the deployment does not
  store adds one frame request. Each request can repeat one time after a 401 (`PRX-IMP-3`). A
  request for several frames does this work for each frame. A series thumbnail, and the
  thumbnail or the `rendered` resource of a whole slide VOLUME instance, are the exceptions to
  "only that resource": they read the metadata of the whole series (`PRX-IMP-9`, `PRX-IMP-34`).
- **PRX-IMP-6** Metadata: fetch, rewrite BulkDataURI values, store in S3, then respond. The
  proxy gives series and instance metadata only. A request for the study-level
  `studies/<s>/metadata` returns 404, because its answer must hold the metadata of every series.
- **PRX-IMP-7** Frames and bulkdata that the rule leaves unchanged: stream the upstream
  response to the client and write the same bytes to S3 in parallel. Current code: the proxy
  reads the part into memory, stores it, then answers. The IDC limit of about 32 MB per
  response keeps the memory use small. Change to a stream when larger objects must pass.
- **PRX-IMP-8** Compression runs per frame, when the frame arrives. The proxy stores only the
  frames that clients requested. No series-level derived work.
- **PRX-IMP-9** (`PRX-USR-4`) A thumbnail miss reads the stored metadata (the metadata handler
  fills a miss), gets the stored frame (the frames handler fills a miss), and renders it with
  the rules `PRX-IMP-33` to `PRX-IMP-36` and a viewport of 256 x 256 (D16). The proxy sends no
  `rendered` request to the upstream. An instance uses its first frame. A series uses its middle
  instance and the middle frame of that instance. A whole slide image uses the image of
  `PRX-IMP-34`. A study queries `studies/<s>/series`, drops the non-image modalities, sorts by
  SeriesNumber, and uses the first series that gives a thumbnail (D12). The proxy skips a
  series that gives none: video, an upstream 4xx other than 429, or a `RenderError` of the
  render module (a failure of `renderFrame` or `cs3dRender`). Each other error ends the
  request: an upstream 429 or 5xx, a store error, a network error, or a code error. The web
  server also skips each failed series, but when no series gives a thumbnail and one series
  failed with an error that is not a `RenderError`, it answers 500, not 404. In the web server,
  a frame file that is not local (a partial deployment) makes `readPixelData` fail with
  `ENOENT` or "Failed to read bulk data". The web server changes that failure to a
  `RenderError`, so it gives 404 and skips the series, as a missing frame does in the proxy.
  Another failure of `readPixelData` gives 500.
  A series or instance request whose metadata has a non-image modality returns 404
  before the frame request. The proxy stores the JPEG at the `create-dicomweb thumbnail` key.
  No thumbnail for video. The web server makes a missing thumbnail with the same rules
  (`PRX-IMP-38`).
- **PRX-IMP-15** A frame that the rule compresses (`PRX-USR-8`): fetch the original, encode,
  store, then answer from memory in the requested form.
- **PRX-IMP-16** (`PRX-USR-8`, `PRX-USR-15`) The rule reads the metadata attributes and the transfer syntax of the frame
  response (PRX-IMP-24). When the part of the frame response has no `transfer-syntax`
  parameter, the proxy uses the syntax that its request named. When the request named none
  (`transfer-syntax=*`, or the fallback `Accept`), the proxy uses the syntax of the media type
  of the part: the default syntax of PS3.18 (for example `image/jls` gives `.80`), and for
  `image/jpeg` the SOF marker of the codestream (`.50`, `.51`, or `.57`). Only when none of
  these gives a transfer syntax, the rule assumes Explicit VR Little Endian
  (`1.2.840.10008.1.2.1`) for images, and JPEG baseline (`1.2.840.10008.1.2.4.50`) for WSI.
  The encode reads the image description from the stored metadata. For a native colour frame
  of a native upstream instance, PhotometricInterpretation and PlanarConfiguration come from
  the upstream metadata, because the stored metadata holds the values of the final form. A
  frame miss gets that upstream metadata only when the stored metadata was already in S3, so
  the count of `PRX-USR-7` holds. When the stored metadata has no (0008,3002) and the frame
  has PlanarConfiguration 1, the rule does not apply, and the frame is stored as it arrived.
  After an encode failure, the stored frame has the syntax of the source, and (0008,3002)
  keeps its value (`PRX-USR-15`: the value is a suggestion).
  The metadata handler removes every group 0002 element.
  It writes `AvailableTransferSyntaxUID` (0008,3002) only when the upstream gives a transfer
  syntax in (0008,3002) or (0002,0010): the destination transfer syntax when the rule
  recompresses, else the stored transfer syntax (D6). When the rule recompresses, the metadata
  handler also sets PhotometricInterpretation (0028,0004) to the value of the stored frames,
  and PlanarConfiguration (0028,0006) of colour data to 0, with `updatePixelHeader` of
  `@dcmjs-org/commands/pixel`. The proxy does not fetch an extra frame
  to find the transfer syntax. On an encode failure the proxy
  stores the original frame, labels it with its own transfer syntax, and logs the failure.
- **PRX-IMP-17** (`PRX-USR-13`, `PRX-USR-17`) A CLI command builds `collections/<id>/studies[/<offset>]` from `idc-index`
  and upstream QIDO queries by StudyInstanceUID. The CloudFront Function maps
  `studies?<parameter>=<id>[&offset=<n>]` (no other filters) to those keys. The parameter
  name comes from configuration. Later pages exist only for collections with more than 1000
  studies. The proxy function returns 404 for every collection query that reaches it (a page
  that S3 does not hold, or a query that the edge does not map), with no upstream request.
  The proxy site template sets no collection parameter, so in that deployment a query with the
  parameter is an ordinary filtered query (`PRX-USR-6`).
- **PRX-IMP-18** Video-capable instances skip the rule and the thumbnail path (`PRX-USR-16`,
  `PRX-USR-4`). The proxy finds a video-capable instance from the stored metadata: a video SOP
  class, or a video transfer syntax in (0008,3002) (`isVideoTransferSyntax` of dcmjs). A frame
  miss of such an instance asks the upstream for the stored form (`transfer-syntax=*`), so that
  the upstream does not decode the video.
- **PRX-IMP-31** (`PRX-USR-5`, D13) Frame variants. The configuration key `variants` lists the
  permitted single-part frame extensions; the default is empty. The edge mapping maps a request
  for one frame to `frames/<n>.<extension>` only when the first media type of the Accept header
  has an extension in `variants`. Every other Accept keeps the path `frames/<n>`, so the client
  gets the stored multipart form. The proxy returns 406 for a path `frames/<n>.<extension>` in
  three cases: the extension is not in `variants`; the path names several frames; or the
  upstream does not send a syntax of that extension. That path is not a DICOMweb form. A
  variant in the stored syntax is stored at `frames/<n>.<extension>`. A variant in another
  syntax comes from the upstream, and the proxy does not store it. The proxy also returns 406
  for a variant in a lossy syntax when the stored frame is lossless (Q20). A stored frame is
  lossy when its syntax has the `lossy` flag of the `uids` table, when its syntax is `.111`
  (the source is JPEG baseline), or when the metadata has LossyImageCompression (0028,2110)
  "01". The proxy site template sets no `variants`, so the CloudFront Function of that
  deployment maps no variant, and a DICOMweb request never gets one of these 406 answers. When
  an operator permits a lossy extension, for example `jpeg`, the edge maps a DICOMweb request
  with `Accept: image/jpeg` to the variant path. For lossless data that request gets 406, not
  the default form of D13.

Rendered resources (`PRX-USR-21`, D16). The rules `PRX-IMP-33` to `PRX-IMP-37` apply to the proxy
and to the web server. Rule c (`PRX-IMP-35`) differs: the proxy uses `renderToImageDataCPU` of
Cornerstone3D, and the web server uses the `cs3d` canvas render.

- **PRX-IMP-33** (`PRX-USR-21`, rule a) A frame that a browser shows as it is goes out as the
  stored bytes, unchanged:
  - The frame qualifies when Bits Stored is 8 or less, and PhotometricInterpretation is
    MONOCHROME2, RGB, or `YBR_*`. A frame with more bits (for example 12-bit or 16-bit
    MONOCHROME2) needs a window, and goes to `PRX-IMP-35`. MONOCHROME1 also goes to
    `PRX-IMP-35`.
  - A JPEG baseline frame (`1.2.840.10008.1.2.4.50`) goes out as `image/jpeg`.
  - A JPEG XL frame (`.110`, `.111`, `.112`) goes out as `image/jxl` only when the Accept header
    names `image/jxl`, because most browsers do not decode JPEG XL.
  - Otherwise a JPEG XL JPEG recompression frame (`.111`) goes out as the JPEG baseline bytes
    that it holds: `transcodeFrame` repacks the bitstream with no pixel decode, and gives the
    original JPEG back. The other JPEG XL frames go to `PRX-IMP-35`.
  - The frame qualifies only when it fits into the `viewport`: no viewport, or Columns and Rows
    not over the viewport width and height. A thumbnail has the viewport 256 x 256. A larger
    frame goes to `PRX-IMP-35`.
  - A request with a `window`, a `quality`, or a source region goes to `PRX-IMP-35`, so that
    the parameter has an effect.
- **PRX-IMP-34** (`PRX-USR-21`, rule b) The thumbnail and the instance `rendered` resource of
  a whole slide image use one image of the pyramid. A whole slide VOLUME instance has the WSI
  SOP class, `VOLUME` in ImageType, and more than one frame. The pyramid holds the WSI
  instances of the same series with the same PyramidUID (0008,0019). With no PyramidUID, the
  pyramid holds the instances with the same FrameOfReferenceUID and ContainerIdentifier. The
  image is frame 1 of the instance of the pyramid with `THUMBNAIL` in ImageType and one frame.
  With no such instance, the image is the VOLUME level with the fewest pixels
  (TotalPixelMatrixColumns x TotalPixelMatrixRows):
  - When DimensionOrganizationType is `TILED_FULL`, the level has 64 tiles or fewer, and the
    matrix has 16 M pixels or fewer, the render composes all tiles of the level. The tiles are
    in row-major order: each tile has Columns x Rows pixels, in the matrix of
    TotalPixelMatrixColumns x TotalPixelMatrixRows. The render places each tile as it decodes
    it, so one decoded tile at a time is in memory, with the matrix.
  - Each tile is one stored frame. On a first request the proxy gets the tiles with at most 8
    frame requests in parallel. 64 tiles thus take about 8 times the time of one frame miss
    (for example about 8 s at 1 s for each frame), within the 60 s limit of the function URL
    and of CloudFront. The web server reads the tiles from its files.
  - Otherwise the image is frame 1 of the level (known limit: `TILED_SPARSE`, more than 64
    tiles, or more than 16 M pixels shows one tile).

  A series thumbnail of a series with a VOLUME instance uses the pyramid of the first VOLUME
  instance. A series thumbnail never uses an instance with `LABEL` or `OVERVIEW` in ImageType.
  `PRX-IMP-33` applies to the frame of a THUMBNAIL instance.

  Known limit of the web server: the `cs3d` render takes one frame, so a level of several tiles
  shows its frame 1.
- **PRX-IMP-35** (`PRX-USR-21`, rule c) Every other frame is decoded and rendered in process.
  The web server uses the `cs3d` render of `create-dicomweb thumbnail` (`cs3dRender`), as before
  D16. That render applies the modality and VOI LUTs, the VOI LUT sequence, and PALETTE COLOR.
  It does not apply pixel padding: `createImage` of `packages/cs3d` and the CPU render of
  `@cornerstonejs/core` do not read Pixel Padding Value (0028,0120). A later change to the
  shared fill functions of Cornerstone3D will give both servers the same padding result:
  - The web server gives `cs3d` the size of `fitSize` of the shared module as the JPEG width
    and height, so the two servers give the same size.
  - The `window` parameter replaces WindowCenter, WindowWidth, and the VOI LUT sequence in a copy
    of the metadata, because `cs3d` has no window option.
  - The `quality` parameter goes to the canvas JPEG encoder as `quality / 100`. With no
    `quality`, the web server uses 0.6, as `create-dicomweb thumbnail` does.

  The proxy has no `canvas` (D9), and renders with `renderFrame` of the shared module:
  - `decodeFrame` of `@dcmjs-org/commands/pixel` decodes the frame with the WASM codecs. The
    stored metadata describes the stored frame (`PRX-USR-15`).
  - `createImage` of `@radicalimaging/cs3d` (the function of the web server render, with no
    canvas) makes the Cornerstone3D image. It applies the colour conversion (`YBR_*` to RGB),
    PALETTE COLOR, the Modality LUT sequence, and the VOI LUT sequence. A copy of the metadata
    gives it the interleaved samples, the matrix size of a composed level, and the photometric
    interpretation after the decode (`photometricAfter` of `@dcmjs-org/commands/pixel`: the
    JPEG baseline, JPEG extended, and JPEG XL `.111` decoders give RGB).
  - `utilities.renderToImageDataCPU` of `@cornerstonejs/core` 5.28.0 renders the image to RGBA
    with the CPU render of Cornerstone3D: the rescale, the LUTs, the VOI window, and
    MONOCHROME1. The window is the `window` parameter, else the first WindowCenter and
    WindowWidth of the metadata, else the range of the frame. A `window` parameter also
    removes the VOI LUT sequence, as in the web server; it has no effect on a colour image, as
    in the web server. The render keeps one channel of a gray image and three channels of a
    colour image.
  - `pixelDataType` of `packages/cs3d` keeps only the Bits Stored of an 8-bit or 16-bit sample
    (mask, or sign extension), for both servers. `createImage` shifts colour samples over 8
    bits to 8 bits before the colour conversion (not PALETTE COLOR indices). `fromDataset`
    reads a palette descriptor that dcmjs keeps as InlineBinary (VR `US|SS`).
  - Before `createImage`, the proxy masks 32-bit integer samples to Bits Stored, and moves
    them to 16 bits from their minimum (scaled when the range is over 16 bits), with the
    rescale of the metadata changed (`forCs3d`). The LUT of Cornerstone3D has one entry for
    each stored value. For 32-bit samples, the Modality LUT sequence and the VOI LUT sequence
    do not apply.
  - The image is fitted into the `viewport`, with its aspect ratio, and is never enlarged.
    A side of 32 or more pixels stays at 32 or more, so the image can be larger than the
    viewport in one direction. For example, `viewport=32,32` on a 2560 x 3328 frame gives
    32 x 42 pixels, not 25 x 32.
  - `encodeFrame` encodes the image as JPEG baseline, with the `quality` parameter (default 90).
  - The parameters: `viewport` has 2 values, a width and a height of 32 or more, or 6 values
    with a source region; `window` has 2 or 3 values (the function is ignored); `quality` is 1
    to 100. Another form gives 400. The minimum viewport of 32 x 32 and the minimum side of the
    fit avoid the encoder failure below.
  - Source region: `renderOptions` maps the PS3.18 `sx,sy,sw,sh` to the Cornerstone3D
    `displayedArea`, which counts from 1: `tlhc = (sx+1, sy+1)`, `brhc = (sx+sw, sy+sh)`.
    `renderToImageDataCPU` crops its result to that area, and a part outside the image is
    opaque black. The fit then applies to the region. A region needs whole pixels, `sx` and
    `sy` of 0 or more, `sw` and `sh` of 32 or more, and 16 M pixels or fewer (the composition
    limit of `PRX-IMP-34`); another region gives 400. Rule a does not apply to a region.
  - The web server renders a source region with `getRenderedBuffer` of `packages/cs3d`: the
    canvas render (`renderToCanvasCPU` of Cornerstone3D 5.28.0) ignores the viewport options,
    so for a region `getRenderedBuffer` calls `renderToImageDataCPU` with the `displayedArea`,
    puts the result on a canvas, and scales it to the `fitSize` size of the region. The region
    render does not correct the pixel aspect ratio.
  - Not done (known limits of both servers): pixel padding (Pixel Padding Value and Pixel
    Padding Range Limit), the windows of the per-frame functional groups, and VOILUTFunction
    SIGMOID (`createImage` sets LINEAR). `createImage` reads the palette and the LUT data only
    from InlineBinary or values in the metadata; a BulkDataURI fails the render. The proxy fit
    takes the nearest sample, not an area average. `renderToImageDataCPU` renders the whole
    image before the crop, so the memory of a region render is that of the whole image.
    `createImage` has no conversion for `YBR_PARTIAL_422` (the render fails).
  - The palette data of a BulkDataURI in the proxy: before the render, the proxy gets the
    bulkdata of each palette data attribute (0028,1201 to 0028,1203) from the store, or with
    the bulkdata handler on a miss (D7), and puts it in a copy of the metadata as InlineBinary.
    The web server reads the metadata of `create-dicomweb`, which holds a palette inline.
    The JPEG encoder of `@cornerstonejs/dicom-codec` 1.2.0 writes a progressive JPEG, and fails
    when the JPEG is larger than the samples, for example for a noisy image with a side under
    32 pixels. A stored frame with a side under 32 pixels can thus still fail (known limit).
- **PRX-IMP-36** (`PRX-USR-21`, rule d) The instance `rendered` resource renders frame 1, also
  for a multi-frame instance that is not a whole slide image. The proxy does not copy the 400
  of the upstream. A frame number of 0, or over NumberOfFrames, gives 404. A `viewport` with a
  width or a height under 32 gives 400 from `renderOptions`, in the proxy and in the web
  server (`PRX-IMP-35`).
- **PRX-IMP-37** (`PRX-USR-21`, rule e, `PRX-IMP-26`) A rendered result is stored with the key
  form of the thumbnail: at the path of the request, `<instance>/rendered` or
  `<instance>/frames/<n>/rendered`, as `image/jpeg`. So the second request is a storage hit.
  The local file of the web server has the extension of its type (see below).
  - Only a JPEG answer to a request with no render parameter (`viewport`, `window`, `quality`)
    is stored, because S3 ignores the query string. A parameter key matches in any case.
  - The proxy and the web server use the first value of a repeated parameter key. The web
    server reads the raw query string, because Express joins the values of a repeated key.
  - The CloudFront Function maps a `rendered` or `thumbnail` request with a render parameter to
    `<path>/parameters`, with the query string. S3 never holds that key, so the proxy renders
    the request with the parameters, and does not store it (this changes D14 for these
    resources). The web server also renders such a request, and does not store it.
  - A JPEG XL answer of the proxy is not stored, and has `Cache-Control: no-store`. The
    CloudFront cache key has no Accept header.
  - A local file of a rendered resource has the extension of its type: `rendered.jpg` (JPEG),
    `rendered.jxl` (JPEG XL), or `rendered.png` (PNG, written by `mkdicomweb --rendered`). The
    web server writes `rendered.jpg`, through a temporary file and a rename. When the write
    fails, it deletes the temporary file, logs, and sends the image.
  - The web server sends `.../rendered` from the file with the extension, with the type of the
    extension (`findRenderedFile` of `static-wado-util`). The web server sends a JPEG XL file
    only when the request accepts `image/jxl`. Else it renders the image, as for a missing file.
    Older data can have a `rendered` file
    with no extension. When no file with an extension exists, the web server reads the
    signature of that file (JPEG `FF D8 FF`, PNG `89 50 4E 47`, JPEG XL `FF 0A` or the ISO BMFF
    box `JXL `) to get the type. The file with the extension wins.
  - The upload (`s3-deploy`, `static-wado-deploy`) removes the extension from the object key
    (`fileToKey` gives `.../rendered`), and `fileToContentType` gives the type of the extension.
    The upload renames an older `rendered` file with no extension to the name of its
    signature before the upload. When a file with an extension exists, the upload skips the
    older file. When the rename fails (for example a read-only source), the upload logs a
    warning, and stores the file under the key with no extension, with the type of its
    signature. `fileToContentType` keeps `image/jpeg` for a `rendered` file with no extension
    that is not renamed (a dry run, or an unknown signature). The S3 key never has an
    extension.
  - Known limit: an older `rendered` object in S3 can keep the type `image/jpeg` for PNG data.
    After the rename, the upload skips the file when S3 holds the key with an equal size. The
    upload has no option to send it again: delete the S3 object, and upload again. A retrieve
    of such an object writes `rendered.jpg` with the PNG data, so the web server then also
    sends the PNG data as `image/jpeg`.
  - A retrieve from S3 writes the key `.../rendered` to the local file with the extension of
    its content type (`rendered.jpg`, `rendered.png`, `rendered.jxl`), else to `rendered`. A
    retrieve skips the key when one of these local files exists. A key `frames/<n>` with only a
    `rendered` child stays a frame file.
  - An upload deletes the `rendered` files of the instance with its thumbnail (SQR-D5), with
    and with no extension. When
    the directory has the older `rendered/` directory (`rendered/1.jpg`, `index.mp4`,
    `index.pdf`), the older handler serves it, and the upload does not delete it.
  - The web server also gives these requests of an instance `rendered` resource to the older
    handler (`renderedMap`): a first media type of `application/pdf` or `video/mp4` (the
    `accept` parameter wins over the `Accept` header, and the type matches in any case), and an
    instance that is not an image.
    A PDF or a video type later in the list (for example with a low `q`) does not count.
  - Known limit: in the web server, an upload of a new THUMBNAIL instance deletes the files of
    that instance only. The stored `thumbnail` and `rendered` files of the other instances of
    the pyramid, and of the series, stay until their own upload.
- **PRX-IMP-38** (`PRX-USR-21`, D16) One shared module holds the rules `PRX-IMP-33` to
  `PRX-IMP-36`: `@radicalimaging/static-wado-util/render` (`renderFrame`, `storedImage`,
  `fitSize`, `instanceImage`,
  `seriesImage`, `studySeriesOrder`, `renderOptions`, `hasRenderParameters`, `isImage`,
  `isVideo`, `NON_IMAGE_MODALITIES`, `RENDER_PARAMETERS`).
  - The proxy and the web server both depend on `static-wado-util`. Each caller reads the
    metadata and the frames from its own store: the proxy with the frames handler, the web
    server with `readPixelData` of `create-dicomweb`.
  - The web server makes a missing study thumbnail with `studySeriesOrder` and the series
    index of the study, as the proxy does with its upstream series query (D12).
  - The CloudFront Function has no imports, so it has its own copy of `RENDER_PARAMETERS`. A
    test checks that the two lists are equal.
  - The module uses `@dcmjs-org/commands/pixel` for the decode and the encode, `createImage`
    of `@radicalimaging/cs3d` (imported by its path, so with no `canvas` or `jsdom`), and
    `renderToImageDataCPU` of `@cornerstonejs/core` 5.28.0 (decision of 2026-12-03). That
    render reuses the CPU render pipeline of Cornerstone3D, so that the image of the proxy
    stays close to the image of the viewer. `packages/cs3d` uses the same Cornerstone3D
    version, so the repository has one version. The web server takes the frame choice,
    `storedImage`, and `fitSize` from the module, and renders with `cs3d` (`PRX-IMP-35`). The
    `create-dicomweb thumbnail` command keeps `cs3d` (decision of 2026-12-03). The packaging
    options are in the appendix section "Packaging of the local render".
  - `createImage` is TypeScript, and `packages/cs3d` mixes ES modules and CommonJS. The module
    thus runs in the esbuild bundle of the Lambda function, under bun, and in jest, but not in
    plain Node.

Storage format:

- **PRX-IMP-10** The proxy writes S3 keys, content types, and content encodings with the
  `S3Ops` rules (`fileToKey`, `fileToContentType`, `fileToContentEncoding`). Those functions
  are in the shared module `@radicalimaging/static-wado-util/storageFormat`, so that the
  Lambda function does not import deploy code. The stored index forms (`PRX-USR-6`) are the
  files that `create-dicomweb` writes: `studies/<s>/index.json.gz`,
  `studies/<s>/series/index.json.gz` (the series list, from one upstream answer with no
  paging), and `studies/<s>/series/<x>/series-singleton.json.gz`. The proxy stores an index
  file only for a request form that the edge maps to that key (`PRX-IMP-2`). For a series,
  the forms are `studies/<s>/series/<x>` and `studies/<s>/series?SeriesInstanceUID=<x>`, with
  no other filter. Every other series query passes through.
- **PRX-IMP-39** (`PRX-USR-22`) Response headers:
  - Stored files: `fileToContentType` gives `application/dicom+json` to the DICOM JSON files
    of the layout: `index.json`, `series-singleton.json`, and `metadata` (with or without
    `.gz`). Another `.json` file keeps `application/json`. The proxy (`storeJson`),
    `s3-deploy`, and the static handler of the web server use the function, so every answer of
    a compressed stored file has the same type. An uncompressed file of the web server keeps
    the type of `send`, for example `application/json` for `index.json`. One exception is
    older than this rule: the web server answers a compressed `bulkdata` file as
    `multipart/related`, and `fileToContentType` gives `application/octet-stream` to a
    `bulkdata` file with no `.mht`.
  - The static handler of the web server (`gzipHeaders`) sets the type only when no earlier
    handler set a type. It gives the path relative to the static root, so that the name of the
    root folder cannot change the type. The client (viewer) files use `mime.contentType` of the
    name without `.gz`.
  - An object that an older release stored keeps `application/json`. `s3-deploy` skips an
    object of the same size, so a new deploy does not change the type of that object. This is
    a known limit. To retype an object, a `CopyObject` with `MetadataDirective: REPLACE` must
    set again `ContentType`, `ContentEncoding`, `CacheControl` and the user metadata (`hash`).
  - A web server answer that a build makes in memory also has `application/dicom+json`.
    Express adds `; charset=utf-8` to a string body, so the parameter can differ. The media
    type is the same.
  - A successful pass-through query answer of the proxy with the type `application/json` or
    `application/dicom+json`, or with no type, gets `application/dicom+json`. Another type, for
    example `multipart/related` with its boundary, stays as it is. `DicomWebFetch.request`
    throws on a non-ok answer, so an upstream error answer becomes an `errorResponse` with the
    upstream status. A status outside 400 to 599 becomes 502.
  - `dicomwebjs` of dcmjs-commands 1.2.0 and later reads `application/dicom+json` (`httprequest`
    of `src/webRetrieve.js` parses every `+json` type). Version 1.1.0 and earlier parse only
    `application/json`, and do not parse these answers.
  - A stored `.gz` object answers with `Content-Encoding: gzip`, also to a request with
    `Accept-Encoding: identity` or with no `Accept-Encoding`. CloudFront cannot change this:
    CloudFront compresses an uncompressed origin answer, but it never decompresses an answer.
    The web server has the same limit (`express.static` of the `.gz` file). Only the Part 10
    answer of the web server decompresses for a client that does not accept gzip.
  - An error answer of the proxy (`errorResponse`) has the body `{"status":<status>}` with
    `Content-Type: application/json`. The proxy always sets a type and a body on an error
    answer, so that the client never depends on the default of the platform. A successful
    answer with no body has no type.
  - The 404 answer of the fallback handler, a failed range request, an error of the Part 10
    handler, an error of STOW-RS, and a 503 of a build of the web server have a `text/plain`
    body. An error of a thumbnail or a `rendered` resource of the web server
    (`createMissingThumbnail`) has a JSON body `{"error":<message>}` with `application/json`.
    The render paths of the proxy use `errorResponse`.
- **PRX-IMP-11** The metadata rewrite emits BulkDataURI values in the S3 key form (without
  `.mht.gz`), relative to the metadata document (`PRX-USR-3`). Proxied non-pixel bulkdata has
  the key of D7, for the instance that the upstream URI names. Every other BulkDataURI with no
  key form (a query string, no `/studies/` path, or a value that `new URL` cannot parse) gets
  the hashed key of D7: `bulkdata/hash/<the first 32 hex digits of sha256(URI)>` of the
  instance that holds the URI (`hashedBulkDataPath` of the storage-format module). On a miss of
  a hashed key, the proxy reads the upstream metadata of that instance, finds the BulkDataURI
  with the same hash, and gets that URI from the upstream. When no URI has the hash, or the
  URI is not a valid URI, the proxy returns 404 with no bulkdata request.
- **PRX-IMP-12** Transcoding uses `@dcmjs-org/commands` (dcmjs-commands, 1.1.0 or later, on dcmjs 1.1.0) as a
  library, through the subpath export `@dcmjs-org/commands/pixel` of the per-frame codec API. dcmjs-commands gets JPEG-LS and HTJ2K
  targets, and the compression rule as `selectTargetSyntax(metadata, rules)`.
- **PRX-IMP-22** The proxy uses small functions of this repository for the metadata rewrite,
  the multipart wrap, and the S3 key rules. It does not use the dcmjs-commands writer. The
  multipart boundary of a stored object comes from a hash of its key, so that two concurrent
  first requests store and return the same bytes (`PRX-USR-14`). The answer for several frames
  also uses a boundary from a hash of its request key, so that a repeat gives the same bytes.
- **PRX-IMP-23** The upstream client is `DicomWebFetch` of `@dcmjs-org/commands/dicomweb-fetch` (headers,
  streaming bodies, per-request `Accept`). No `jsdom` and no `dicomweb-client` in the zip
  function.
- **PRX-IMP-24** A frame request to the upstream asks for the request form of the final form
  in (0008,3002) of the stored instance metadata (D5), with the media type of the request form.
  The configuration lists the frame syntaxes that the upstream sends, with their media types;
  the default is the IDC 406 list of the facts below. After a 406 or 500, the request sends
  `Accept: multipart/related; type="image/*"` first and `multipart/related;
  type="application/octet-stream"` second.
  Part 10 requests send `multipart/related; type="application/dicom"; transfer-syntax=*`. A
  frame request of a video-capable instance sends `transfer-syntax=*` (`PRX-IMP-18`). The
  rule decides per frame from the media type and transfer syntax of the response.
- **PRX-IMP-25** On an upstream error the proxy passes the status to the client and stores
  nothing. CloudFront caches a 404 for 5 minutes, and every other error for 10 seconds (for
  example a 429, a 5xx, or a 401 or 403 of an upstream auth fault). `PRX-IMP-39` gives the
  body and the type of an error answer (`errorResponse`). The proxy passes `Retry-After`
  through and logs each 429 with the request key. The status is the status of the request that
  the client made (`PRX-USR-20`). When an upstream request for an instance (the request of the
  client, or a different request such as the instance metadata request of a frame miss) gives
  500 or 502 with no `Retry-After`, the proxy checks whether the series holds the instance:
  the stored instance metadata first, then the stored series metadata, then the upstream
  series metadata. When the series has no such instance, or the series does
  not exist (an empty answer or 404), the proxy returns 404. Otherwise, and when the check
  fails, the proxy returns the status of the upstream request. A successful request makes no
  extra upstream request. The check stores the series metadata by the same rule as a client
  series metadata request (`PRX-IMP-26`, `PRX-IMP-27`). An upstream can give a 5xx for the
  metadata of an unknown instance: the IDC public proxy gives 502.
  Known limit: the proxy returns 404 for an unknown instance only when the upstream gives 404,
  500, or 502 (500 and 502 with no `Retry-After`). The proxy passes every other upstream
  status through, so `PRX-USR-20` holds only for an upstream that answers with one of these
  statuses. Accepted cost: a Part 10 or bulk data request that gets 500 or 502 also reads the
  series metadata, and on a miss stores it and the metadata file of each instance of the
  series (`PRX-IMP-27`), one time for each series. An upstream answer with no record (204,
  200 with `[]`, or 404) for a query with a stored index form is not an error, and
  the proxy stores nothing (`PRX-USR-6`, D15, `PRX-IMP-26`). The study query and the series
  query return 200 with `[]` and `Content-Type: application/dicom+json`. The series list
  `studies/<s>/series` returns 404 with the body of `errorResponse`. A query that passes
  through and gets an upstream 204 also returns 200 with `[]`. Each of these answers has
  `Cache-Control: max-age=60`, the time of a query that passes through; the 404 of the series
  list does not use the 5 minutes of `errorResponse`. Exception: an upstream 404 of a query
  that passes through is an upstream error. The proxy sends that 404 on with the cache time
  of 5 minutes above. CloudFront keeps the 200 for its `max-age` value, by the general
  expiration rule, because the cache policy of the proxy site has `MinTTL: 0`. CloudFront
  keeps the 404 of the series list for the larger of `max-age` and the error caching minimum
  TTL (10 s by default). Confirm with the `X-Cache` header after a deployment. The time is
  short, so a study that the upstream gets later shows within a minute. A shorter time (10 s)
  would send more repeats of a wrong UID to the upstream, with no gain for a viewer. The proxy
  logs each upstream 404 that it answers as no match, with the path and the query, so that an
  operator can see a wrong upstream URL. The web server returns 200 with `[]` for
  `studies?StudyInstanceUID=<x>` and `studies/<s>/series?SeriesInstanceUID=<x>` when a build
  on demand found no data and the directory of the study or the series does not exist
  (`noMatch` of `indexOnDemandController.mjs`). It keeps `next` (404) for the series list, for
  a value that is not one UID (a list or a repeated key), for a directory with no readable
  data, with `createIndexOnDemand: false`, and with `hashStudyUidPath`. With a `proxyAe`
  configuration (`hasProxyFallback` of `setRoutes` in `routes/server/studies.mjs`), both
  controllers keep `next`. The study query then gets 404 from `notFoundController`: no route
  sends a study query to the remote AE. For a series search, `seriesSingleMap` or `qidoMap`
  sets `req.url` to a path under `/studies/<s>/series/`, so the request reaches the fallback
  route `/studies/:studyUID/series/{*path}` (`defaultGetProxyController`, bulk). That route
  runs `cmoveServices.findMove`: a series-level C-FIND of the study at the remote AE, and a
  C-MOVE of each found series to `staticWadoAe`. It answers 200 with the C-FIND results, and
  does not apply the SeriesInstanceUID filter. A network error of the remote AE ends the C-FIND
  with no result, so the answer is 200 `[]`. Another error of `findMove` goes to `next` (404).
  Known limits (D15): the path forms `studies/<x>` and `studies/<s>/series/<x>` share the
  CloudFront and S3 key of the query forms (`PRX-IMP-2`), so they also return 200 with `[]`,
  and not 404. The series query does not check that the study exists, so a series query on a
  study that does not exist returns 200 with `[]`, in the proxy and in the web server.
- **PRX-IMP-26** Stored data is final: no TTL, no version marker, no invalidation. An operator
  deletes a study prefix in S3 by hand to get a fresh copy. The proxy never writes over an
  object that S3 holds: the S3 store writes with `If-None-Match: *`, and accepts 412 (the key
  exists) and 409 (a concurrent write of the key) as success. The proxy reads a stored object with its `Content-Encoding` (gzip),
  for example a frame that `create-dicomweb` wrote as `frames/<n>.mht.gz`. When the proxy
  cannot read a stored object, the request fails with 500, and the object stays unchanged.
  The series metadata that a thumbnail or the unknown-instance check of `PRX-IMP-25` stores is
  also final. For an upstream whose series still gets new instances, the stored series
  metadata does not show the instances that arrive later, and a request for such an instance
  can return 404 after a 500 or 502 of the upstream.
- **PRX-IMP-27** One upstream series metadata response writes the series metadata and every
  instance metadata file of the series, in parallel with a limit.

Deployment:

- **PRX-IMP-13** Plain CloudFormation templates (YAML) in the repository, deployed with
  `aws cloudformation deploy` or a small Node script on the AWS SDK v3. No CDK bootstrap, no
  `cdk.out`, no asset staging.
- **PRX-IMP-14** The templates replace all of the `s3-deploy` CDK stacks now: the root site
  (`/dicomweb/*`), the upload site (`/lei/*`), the client site with its SPA CloudFront
  Function, the response headers policy, and the hosted zone / certificate configuration.
  Separate sibling templates for site, proxy, and DNS.
- **PRX-IMP-19** DocumentDB is removed: `createDocumentDb.ts`, the `indexGroup` DocumentDB
  path, and the cluster itself.
- **PRX-IMP-20** Conversion of a CDK stack by import: (1) set `DeletionPolicy: Retain` on the
  buckets and the distribution, by an update of the old stack with the edited JSON of
  `GetTemplate`; (2) delete the old stack; (3) create the new stack with a CloudFormation
  resource import; (4) switch from OAI to OAC. A `--dry-run` prints each step. The DocumentDB
  cluster is not retained, so step 2 deletes it.
- **PRX-IMP-21** (`PRX-USR-11`) The deploy script reads the existing `static-wado.json5` and
  maps its key names to the template parameters. `packages/s3-deploy` keeps `S3Ops`, gets the templates and
  the deploy script, and drops `aws-cdk-lib`, `aws-cdk`, and `constructs`. The proxy is a new
  package (`packages/static-wado-lambda`).

Cloud portability and Release 1 deployment:

- **PRX-IMP-28** Code that touches a cloud service goes through a small interface, with one
  AWS implementation and one local implementation (for tests). The interfaces are: object
  store (`get`, `put`, `exists`); secret source (upstream token); compute (`encode` of one
  frame, with an in-process implementation only, D9); HTTP entry (the core handler takes a web-standard `Request` and returns a
  `Response`; an adapter connects the Lambda function URL). The edge request mapping
  (`PRX-IMP-2`, `-17`) is one pure function that the CloudFront Function wraps. No Azure
  implementation now.
- **PRX-IMP-29** (Release 1, `PRX-USR-19`) A proxy stack template (`proxy.yaml`: the
  function of D9, the function URL, IAM, log groups) and a script `deploy-proxy`. The script
  deploys the stack, then attaches the proxy to the existing distribution through the
  CloudFront API: the function URL origin with an OAC for Lambda, the origin group (existing
  S3 origin primary, failover on 403/404), the viewer-request CloudFront Function, and a cache
  policy for `/dicomweb/*` with the query string in the cache key. The existing S3 origin keeps
  its OAI. `--dry-run` prints the distribution change; `--detach` restores the saved previous
  distribution configuration. The existing CDK stack does not know about the attach: a later
  CDK deploy removes the proxy from the distribution, and Release 2 imports the distribution
  in its attached state.
- **PRX-IMP-30** A standalone proxy site template (`deploy/proxy-site.yaml` of the proxy
  package) creates a new bucket and a new distribution with the proxy, for a new deployment
  and for tests. It does not replace `PRX-IMP-29`. The template:
  - sets `DeletionPolicy: Retain` on the bucket;
  - uses OAC for the bucket and for the function URL (`AuthType: AWS_IAM`);
  - gives the function role `s3:GetObject` and `s3:PutObject` on `dicomweb/*`, and
    `s3:ListBucket`, so that a missing key gives 404 and not 403;
  - uses a cache policy with the query string in the cache key, and no header;
  - answers the CORS preflight (`OPTIONS`) in the CloudFront Function, because neither origin
    answers it.
- **PRX-IMP-32** (Release 1) The proxy reads one JSON object from the environment variable
  `STATIC_WADO_PROXY_CONFIG`, with the keys `root`, `upstream`, `auth`, `allow`, `bucket`,
  `variants`, `collectionParameter`, `upstreamSyntaxes`, and `rules`. The README of
  `packages/static-wado-lambda` gives the meaning and the default of each key. These keys are
  new; `static-wado.json5` has none of them. The proxy site template sets `bucket`, `root`,
  `upstream`, and `allow`, from its parameters `Upstream` and `AllowStudies` (`PRX-USR-9`). The
  optional parameter `UpstreamSecretArn` sets `auth` to
  `{ "source": "secretsManager", "secretId": <ARN> }`, and gives the function role
  `secretsmanager:GetSecretValue` on that secret (`PRX-USR-18`). The template sets no
  `variants` and no `collectionParameter`; the local server reads them. The parameter
  `ReservedConcurrency` (default 20; 0 sets no limit) limits the concurrent runs of the
  function, so a burst of pass-through queries cannot use all of the Lambda concurrency of the
  account.

## Appendix: packaging of the local render

Rule c (`PRX-IMP-35`) needs a decoder and a JPEG encoder in the zip function. The limits of a
zip function are 50 MB zipped (direct upload) and 250 MB unzipped. Before this change the zip
already held the WASM codecs of `@cornerstonejs/dicom-codec` 1.2.0 for the compression rule.

| Option | Content | Effect |
| --- | --- | --- |
| A. Zip with native `canvas` | `canvas` built for Amazon Linux (x64 or arm64), with cairo and pango, plus `cs3d` and `jsdom` | A build on Linux for each architecture. The native libraries add tens of MB, near the 50 MB zipped limit. Reuses the `create-dicomweb` render as it is. |
| B. Container image | The Lambda container image with `canvas` and `cs3d` (the Q14 answer before D9) | Up to 10 GB. Needs an image build and a registry, and a second function. Slower cold start. |
| C. WASM codecs, no canvas (recommended, done) | `decodeFrame` and `encodeFrame` (JPEG baseline, libjpeg-turbo WASM) of `@dcmjs-org/commands/pixel`, `createImage` of `cs3d`, `renderToImageDataCPU` of `@cornerstonejs/core`, and the tile and fit code in `static-wado-util/render` | No new package in the `node_modules` of the zip. One function, one architecture-free build. |
| D. Pure JavaScript JPEG encoder | `jpeg-js` (a dependency of dcmjs-commands) in place of the WASM encoder | Not necessary: option C already has an encoder. |

The decision is option C. The esbuild bundle (`dist/lambda/index.mjs`) holds the render
module and the parts of `@cornerstonejs/core`, `@cornerstonejs/metadata`, `@kitware/vtk.js`, and
`gl-matrix` that the CPU render imports: the bundle grew from 1.94 MB to 2.92 MB. The
`node_modules` of the zip does not change. The `create-dicomweb` render (`cs3d`,
`getRenderedBuffer`) stays for the `thumbnail` command and the web server, because it uses
`canvas`.

## Appendix: facts

These facts are the base of the design. They come from code and documents, as each section
states.

### Facts to check at the start of the implementation

These facts do not block a decision. The live checks of the IDC proxy are in the next section.

- Lambda runtime: dicom-codec declares `engines.node >= 24`. The zip function loads the codecs
  (D9), so it uses the `nodejs24.x` runtime.

### Facts from the live check of the IDC public proxy (2026-11-05)

Upstream: the IDC public proxy (URL in the section about the IDC upstream below), no auth. Client: the `DicomWebFetch` class
(`@dcmjs/commands/dicomweb-fetch`, now `@dcmjs-org/commands/dicomweb-fetch`) of the dcmjs-commands branch `feat/dicomweb-fetch-client`,
commit `1eafa43`, and `fetch` with an explicit `Accept`. `dicomwebjs dump` prints nothing for a
QIDO or metadata URL and exits 0 (see the last item). Total transfer: about 30 MB read.

Test instances (one instance each):

| Kind | StudyInstanceUID | SOPInstanceUID | Stored form |
|---|---|---|---|
| CT | `1.2.840.113654.2.55.8191733375219125995341921872104648622` | `1.2.840.113654.2.55.253757522837977461742488072218984793581` | 512x409, MONOCHROME2, 16 bit, `1.2.840.10008.1.2.1` |
| SM | `2.25.142706219041623035237066035829917608689` | `1.3.6.1.4.1.5962.99.1.3120421285.85402270.1738287241637.31.0` | 174 frames of 256x256, YBR_FULL_422, `1.2.840.10008.1.2.4.50` |
| Colour (XC) | `1.3.6.1.4.1.5962.1.2.0.1677425356.1733` | `1.3.6.1.4.1.5962.1.1.0.2.4589.1677425356.1733` | 4096x3061, RGB, 8 bit, `1.2.840.10008.1.2.1` (about 37.6 MB per frame) |

Requests (`$U` is the proxy root):

    GET $U/studies?ModalitiesInStudy=SM&limit=1
    GET $U/series?Modality=CT&limit=3     GET $U/series?Modality=XC&limit=2
    GET $U/studies/{study}/series/{series}/instances/{sop}/metadata     Accept: application/dicom+json
    GET .../instances/{sop}/frames/1   with each Accept value of the table in item 3
    GET .../instances/{sop}            Accept: multipart/related; type="application/dicom"; transfer-syntax=*
    GET {BulkDataURI of 00131010}      Accept: multipart/related; type="application/octet-stream"
    GET $U/studies/1.2.3.4.5.6.7.8.9.999999/metadata | /series | studies?StudyInstanceUID=...

1. **Transfer syntax in the metadata.** The instance metadata has `TransferSyntaxUID`
   (0002,0010) with the stored transfer syntax: CT `1.2.840.10008.1.2.1`, SM
   `1.2.840.10008.1.2.4.50`, XC `1.2.840.10008.1.2.1`. It has no `AvailableTransferSyntaxUID`
   (0008,3002). Other file meta elements are present, for example (0002,0001) as a BulkDataURI.
2. **BulkDataURI form.** Every BulkDataURI is absolute, on the proxy host, with a `/bulk` path
   prefix that the DICOMweb root does not have:
   `https://proxy.imaging.datacommons.cancer.gov/bulk/current/<root path>/dicomWeb/studies/{study}/series/{series}/instances/{sop}/bulkdata/{tag}`.
   Pixel data is `.../bulkdata/7FE00010`. A sequence element has a path form, for example
   `.../bulkdata/00480105/0/00282000` (the ICC profile of the SM instance). The SM metadata
   also has `FFFCFFFC` and `00020001`; the CT metadata has private UN elements
   `00131010`-`00131013`. A GET of `00131010` with the octet-stream `Accept` returned 200, one
   part `application/octet-stream; transfer-syntax=1.2.840.10008.1.2.1`, 4 bytes.
3. **Frame requests** (`frames/1`). "default" is `multipart/related; type="image/*",
   multipart/related; type="application/octet-stream"`.

   | Accept | CT | SM (stored `.50`) | XC (stored `.1.2.1`) |
   |---|---|---|---|
   | default | 200, `image/jpeg; transfer-syntax=1.2.840.10008.1.2.4.70`, 214104 B | 200, `image/jpeg; .4.70`, 34136 B | 200, `image/jpeg; .4.70`, about 17.5 MB |
   | `type="application/octet-stream"` | 200, `application/octet-stream; .1.2.1`, 418816 B | 200, octet-stream `.1.2.1`, 196608 B (decoded) | 500, `text/html`, empty body |
   | octet-stream first, then `image/*` | 200, octet-stream `.1.2.1` | 200, octet-stream `.1.2.1` | 500 (no fallback to `image/*`) |
   | `type="application/octet-stream"; transfer-syntax=*` | 200, octet-stream `.1.2.1` | 200, `image/jpeg; .4.50`, about 3.1 KB (stored bytes) | 500 |
   | `type="image/*"; transfer-syntax=*` | 406, `text/plain` | 406 | 200, `.70` |

   - The server honours the order of the media types: the first one wins. When the server
     cannot give the first media type, it returns 500 and does not try the second.
   - `type="image/*"` always gives JPEG Lossless (`.4.70`), also for stored JPEG baseline
     (`.50`). The `.70` SM frame is 11 times larger than the stored frame.
   - Each part carries its own `Content-Type` with `transfer-syntax`.
   - The 406 body lists the supported frame media types: octet-stream with `.1.2.1` or `*`;
     `image/jpeg` with `.70`, `.50`, `.57`, `.51`; `image/png`; `application/x-deflate` with
     `.1.2.8.1`; `image/dicom-rle` with `.1.2.5`; `image/jls` with `.80`, `.81`; `image/jp2`
     with `.90`, `.91`; `image/jphc` with `.201`, `.202`, `.203`; `image/jxl` with `.112`,
     `.110`.
4. **Part 10 with `transfer-syntax=*`.** CT: 200, `application/dicom; .1.2.1`, 420976 B. SM:
   200, `application/dicom; .4.50`, 26879610 B. XC (about 37.6 MB): 500, empty body. Each
   response above about 32 MB failed with 500; a 26.9 MB response passed. The limit is an
   inference; the IDC documents do not give it.
5. **Unknown study** (`1.2.3.4.5.6.7.8.9.999999`): `studies/{uid}/metadata` returns 502,
   `application/json`, empty body, no `Retry-After`. `studies/{uid}/series` and
   `studies?StudyInstanceUID={uid}` return 204 with `Content-Type: text/html`. One request
   only; the 502 can be intermittent.

Not checked: the Google Healthcare store (needs a token), a video instance, and `image/*`
frames of a stored JPEG-LS, JPEG 2000, or HTJ2K instance.

**dcmjs-commands defect.** `dicomwebjs dump` and `instance` print nothing for an HTTP URL and
exit 0. `src/webRetrieve.js` sends no `Accept` header, and parses JSON only when the
`Content-Type` contains `application/json`. The proxy returns `application/dicom+json`, so
`readDicomWeb` returns a Buffer, and the command dumps nothing. dcmjs-commands 1.2.0 fixes
the `Content-Type` part of this defect: it parses every `+json` type (`PRX-IMP-39`).

### Facts from the existing code

Paths are under `packages/`. Nobody tested these facts against a live deployment.

- **No upstream fetch exists.** No package fetches from an upstream DICOMweb service. The
  webserver miss path returns 404 with "TODO, query remote"
  (`static-wado-webserver/lib/controllers/server/notFoundControllers.mjs:5-21`). The only
  proxy is a DIMSE C-FIND / C-MOVE fallback (`proxyControllers.mjs:16-58`). `aeConfig` has no
  URL or auth model.
- **CDK stacks.** No Lambda, no origin group, no API Gateway. The stacks use the legacy OAI,
  not OAC. One CloudFront Function rewrites the client-site SPA paths
  (`s3-deploy/lib/clientSite.ts:44-54`). Behaviors: `/dicomweb/*`, `/lei/*`, and the default
  client site (`static-site.ts:77-84`). No cache policy is set. Versions: `aws-cdk-lib`
  2.272.0, `aws-cdk` 2.1144.0.
- **S3 key convention** (`s3-deploy/lib/S3Ops.mjs`). `fileToKey` (`:113-142`) strips `.gz`
  and `.br`, then `.mht` and `.jhc`, and collapses `index.json` / `index.mht` to the directory
  key. The object has `Content-Encoding: gzip`. `fileToContentType` (`:144-165`) gives
  extension-less frames the type `multipart/related` with no boundary parameter.
- **Local layout** (`file-structure.md`). Frames are always multipart in `frames/<n>.mht[.gz]`
  (`create-dicomweb/lib/instance/DicomWebWriter.mjs:445-494`). Instance metadata is
  `metadata.gz`. Part 10 is `index.mht.gz`.
- **BulkDataURI.** PixelData is `./frames` in both writers.
  - Legacy `static-wado-creator` writes non-pixel bulkdata as `bulkdata/xxx/yy/<hash>.gz`,
    with the BulkDataURI `.../<hash>` (`static-wado-creator/lib/writer/HashDataWriter.js:62-70`).
    The upload strips `.gz`, so the key and the URI match.
  - `create-dicomweb` writes `bulkdata/xx/yy/<hash>.mht.gz` with the BulkDataURI `.../<hash>`
    (`create-dicomweb/lib/instance/writeBulkdataFilter.mjs`). The upload strips `.mht.gz`, so
    the key and the URI match. The local web server and `readBulkData` find `<hash>.mht.gz`
    from `<hash>`.
  - Release 1.11.4 and earlier wrote the BulkDataURI `.../<hash>.mht.gz`. A deployment has no
    object with that key, so the request fails. The local web server still serves these URIs.
    To correct a deployed study, create the study again from its Part 10 files, run
    `createdicomweb series <studyUID> --force`, and deploy the study. Without `--force`, the
    series metadata of an existing study keeps the old URIs.
- **Thumbnail.** `create-dicomweb thumbnail` (`thumbnailMain.mjs`) reads metadata plus one
  frame, decodes, and renders a 256x256 JPEG through `cs3d` (`getRenderedBuffer.ts`). `cs3d`
  renders on the CPU, but uses the native `canvas` addon (node-cairo) and `jsdom`. Video and
  `--rendered` thumbnails shell out to `ffmpeg` and `dcm4che`.
- **Compression in this repository.** Only the legacy `static-wado-creator` transcodes
  (`lib/operation/adapter/transcodeImage.js`). `create-dicomweb` does not transcode. The
  codecs (`@cornerstonejs/dicom-codec` and the `codec-*` packages) are WASM. (Q12 moved
  transcoding to dcmjs-commands.)
- **Multipart conversion.** Only Part 10 has a multipart-to-single-part stream transform
  (`static-wado-webserver/.../part10Controller.mjs:94-145`). Frame retrieval selects an
  existing file by Accept (`byteRangeRequest.mjs:17-79`), and does not convert. Parsers exist
  in `static-wado-util/lib/extractMultipart.js`, `readBulkData.js`, `multipartFile.mjs`.
- **healthlake** is a CLI that imports to AWS HealthImaging and downloads results. It is not
  a proxy.
- **Docs.** No existing document covers a proxy, cloud, or Lambda.

### Facts about the IDC / Google Healthcare upstream

From documents, not from live requests.

- **Public proxy:** `https://proxy.imaging.datacommons.cancer.gov/current/viewer-only-no-downloads-see-tinyurl-dot-com-slash-3j3d9jyp/dicomWeb`.
  No auth. Per-IP egress cap and a global daily cap, reset at midnight UTC; the quota page
  states 15 GB per day. Policy: https://learn.canceridc.dev/portal/proxy-policy.
- **Google store:** `https://healthcare.googleapis.com/v1/projects/nci-idc-data/locations/us-central1/datasets/idc/dicomStores/idc-store-v{N}/dicomWeb`
  (`v23` at the time of the check). OAuth token from any Google account; no IDC quota.
- **QIDO search attributes** (Google conformance statement,
  https://docs.cloud.google.com/healthcare-api/docs/dicom): study level StudyInstanceUID,
  PatientName, PatientID, AccessionNumber, ReferringPhysicianName, StudyDate; series level
  adds SeriesInstanceUID, Modality; instance level adds SOPInstanceUID. No collection filter.
  `collection_id` is a column of `idc-index`, not a DICOM attribute.
- **Paging:** `limit` / `offset` supported. Default 100 (studies, series), 1000 (instances).
  Maximum `limit` 5000 (studies, series), 50000 (instances). Maximum `offset` 1000000.
- **Frames:** with no `transfer-syntax` parameter, Google returns Explicit VR Little Endian
  (`1.2.840.10008.1.2.1`). `transfer-syntax=*` returns the stored form with no transcode. Google
  transcodes from uncompressed, deflate, JPEG, JPEG-LS, JPEG 2000, JPEG XL, HTJ2K, RLE, and
  Deflated Image Frame Compression; not from video syntaxes. No JPEG transcode for colour data
  deeper than 8 bits.
- **Metadata:** BulkDataURI for pixel data, OB/OW/UN, large OD/OF/OL/OV, numeric VM > 512, and
  any value > 100 MiB. Sequences larger than about 1 MiB are omitted with no BulkDataURI.
  `AvailableTransferSyntaxUID` is not listed.

### Facts from dcmjs-commands

The public repository `dcmjs-org/dcmjs-commands`, `@dcmjs/commands` 0.1.0, commit `f2f38ce`.
Read from code, not run. Later changes, in `@dcmjs-org/commands` 0.1.1 (npm, commit `005ed7c`):

- The package name is `@dcmjs-org/commands`.
- The `exports` map has `./pixel` (the per-frame codec API, the header helpers, and
  `selectTargetSyntax` with `DEFAULT_RULES`) and `./dicomweb-fetch` (`DicomWebFetch`).
- The target table has JPEG-LS lossless (`.80`) and HTJ2K lossless (`.201`).
- dcmjs is `@dcmjs-org/dcmjs` 1.0.0-beta.17.

The items below describe commit `f2f38ce`.

- **Transcode command.** `dcmjs transcode` (`src/commands/transcode.js`) works on Part 10
  files, one frame at a time. `dicom_convert` does not transcode pixel data. The MCP server has
  no transcode tool.
- **CLI targets** (`src/pixel/transferSyntaxes.js:22-75`): Explicit VR Little Endian, RLE,
  Deflated Image Frame Compression (`1.2.840.10008.1.2.8.1`), JPEG baseline (`.50`), JPEG XL
  lossless (`.110`), JPEG XL JPEG Recompression (`.111`), JPEG XL (`.112`). No JPEG-LS, no
  HTJ2K in the table, but `encodeFrame` passes the UID to dicom-codec, which has JPEG-LS
  (charls) and HTJ2K (openjph) encoders.
- **`.50` to `.111`** is a bitstream repack with no pixel decode, and is reversible
  (`codec.js:262-300`). A `.111` target needs `.50` input.
- **Decoders:** uncompressed, deflate, JPEG (`.50`, `.51`, `.57`, `.70`), JPEG-LS, JPEG 2000,
  HTJ2K, JPEG XL, RLE.
- **Limits:** 1-bit data can go only to Explicit VR Little Endian, RLE, or deflate. YBR_FULL
  and lossy PALETTE COLOR cannot go to the compressed targets that change pixel values.
- **Per-frame API** (`src/pixel/codec.js`): `decodeFrame`, `encodeFrame`, `transcodeFrame`,
  `isBitstreamTranscode`, `imageInfoFromDict`. Header helpers in `pixelHeader.js`:
  `photometricAfter`, `updatePixelHeader` (transfer syntax, PlanarConfiguration, lossy
  attributes 0028,2110/2112/2114). The package `exports` map does not expose these.
- **No target-selection policy.** The target is always the explicit `--to` value.
- **Video:** no encoder. `dcmjs convert` to MP4 only extracts the existing MPEG-2 / H.264 /
  HEVC stream unchanged (`src/commands/convertVideo.js:104-208`).
- **Codecs** are all WASM (`@cornerstonejs/dicom-codec` ^1.2.0, lazy load). The largest is the
  JPEG XL encoder (2.6 MB). dicom-codec and `@cornerstonejs/codec-libjxl` 1.2.0 both declare
  `engines.node >= 24`. The full `node_modules` of dcmjs-commands is 145 MB, with dev
  dependencies (production size not measured).
- **dcmjs:** depends on `@dcmjs-org/dcmjs` 1.0.0-beta.5.
- **Own Static-DICOMweb writer** (`src/staticdicomweb/`), with layout differences from this
  repository (`part10.dcm`, bulkdata `<h3>/<h3>/<hash>.<ext>`, `series-natural.json.gz`).
- **DICOMweb client:** `DicomWebAccess` wraps `dicomweb-client` 0.11.2 with a `jsdom`
  XMLHttpRequest polyfill. It accepts `headers`. Frame requests carry no `transfer-syntax`
  parameter. `dicomwebjs download` / `part10` have no header option.
