# Implementation: frame renditions and transcode

Status: draft. The pull request #130 adds the code in
`packages/create-dicomweb/lib/alternates/frameRenditions.mjs`,
`packages/create-dicomweb/lib/commands/alternatesMain.mjs`,
`packages/create-dicomweb/lib/commands/transcodeMain.mjs`,
`packages/static-wado-creator/lib/operation/adapter/codecFrame.js` and
`packages/static-wado-util/lib/image/bilinear.js` (`boxAverage`).

This document applies the user requirements of
[Specification: frame renditions and the transcode of the primary frames](../specs/alternate-renditions.md)
(`ALT-U`) to the code. You can change an implementation requirement (`ALT-I`) freely when a
better approach appears. Record the change in this document.

## Implementation requirements

### Renditions

- **ALT-I-1** `FRAME_RENDITIONS` (`frameRenditions.mjs`) defines each rendition as a directory
  name, a transfer syntax and an in-plane reduction (`ALT-U-1`). `jlsThumbnail` has the
  reduction `THUMBNAIL_REDUCTION` = 4. The size of a reduced frame is `Math.round(rows / 4)` x
  `Math.round(columns / 4)`. An instance that is too small for the reduction gets no reduced
  rendition, and the command logs the reason.
- **ALT-I-2** The writer reads each frame once, decodes it with `codecFrame.decodeFrameToBytes`,
  computes each distinct reduction once, and encodes each requested rendition from the same
  decoded frame (`ALT-U-1`, `ALT-U-3`).
- **ALT-I-3** The encoder settings come from the transfer syntax (`codecFrame.js`,
  `DEFAULT_ENCODE_OPTIONS`) (`ALT-U-1`, `ALT-U-3`):
  - `.4.80`: CharLS, `NEAR` 0.
  - `.4.202`: OpenJPH, reversible. OpenJPH writes the RPCL progression order, so the frames
    agree with `.4.202`.
  - `.4.203`: OpenJPH, irreversible, quantization step 0.002. On CT the step gave an RMSE of
    23.8 and a maximum error of 269 stored values.
- **ALT-I-4** The writer writes each frame as `{rendition}/{n}.mht`, with the same
  `multipart/related` part header as `frames/` and the transfer syntax of the rendition
  (`ALT-U-2`). The web server routes `jls/`, `jlsThumbnail/`, `htj2k/`, `htj2kLossy/` (and the
  old name `lossy/`) of an instance to the frame handler of `frames/`.
- **ALT-I-5** The writer does not write a frame whose file exists and has a modification time
  that is not older than the source frame file (`frameFileStat`), unless `force` is given. The
  writer never opens `frames/` for a write (`ALT-U-4`).
  - The modification time check has limits. Frames restored with older modification times keep
    stale renditions, a filesystem with a 2 s time resolution can miss a fast change, and a copy
    that does not keep modification times makes every rendition regenerate. `transcode` rewrites
    `frames/`, so run `transcode` before `alternates`, or the renditions regenerate twice.
- **ALT-I-6** `canEncodeGrayscaleFrames` accepts one sample for each pixel, `MONOCHROME1` or
  `MONOCHROME2`, and `BitsAllocated` 8 or 16. Other instances go into the skip list with the
  reason. An error of the codec on an accepted instance puts the instance into the skip list and
  sets `process.exitCode` to 1. The other instances continue (`ALT-U-5`).

### Reduction

- **ALT-I-7** A reduced rendition uses `boxAverage` (`bilinear.js`), not `replicate`. Each
  destination sample is the average of its source block, with `Math.round` (`ALT-U-6`).
- **ALT-I-8** `boxAverage` uses the `PixelValueModel` of `createPixelValueModel`
  (`pixelValueModel.js`) (`ALT-U-7`):
  - It averages true values (`BitsStored`, `HighBit` and `PixelRepresentation` applied), and
    packs the result as a stored word.
  - It leaves out the samples that `PixelPaddingValue` (and `PixelPaddingRangeLimit`) mark. A
    block with only padding gets the padding value.
  - For a `BINARY` or `LABELMAP` segmentation, it takes the first sample of the block that is
    not 0, not a mean.
  - `transcodeImage.js` uses the same function for the thumbnail of `mkdicomweb
    --alternate-thumbnail`.

### Transcode

- **ALT-I-9** `transcode` reads the transfer syntax from the part header of frame 1. It skips an
  instance that is already in the target syntax, and an instance that `isUncompressedGrayscale`
  does not accept (`ALT-U-8`, `ALT-U-9`). An instance whose frame 1 it cannot read goes into the
  skip list and sets `process.exitCode` to 1 (`ALT-U-9`).
- **ALT-I-10** `transcode` encodes all frames of an instance into `frames.transcoding/` in the
  instance directory. Then it renames `frames/` to `frames.replaced/`, renames
  `frames.transcoding/` to `frames/`, and deletes `frames.replaced/`. An error before the rename
  leaves `frames/` as it was, and sets `process.exitCode` to 1. A failed second rename puts the
  old frames back (`ALT-U-9`).
  - A crash between the two renames leaves no `frames/`. Before `transcode` reads frame 1, it
    calls `recoverReplaceDirectory` (`replaceDirectory.mjs`). When `frames/` is missing and
    `frames.transcoding/` holds a non-empty `{n}.mht` for each frame 1..`NumberOfFrames`, the
    function renames `frames.transcoding/` to `frames/`. Otherwise it deletes
    `frames.transcoding/` and renames `frames.replaced/` back to `frames/`. When the function
    completes the swap, `transcode` writes the transfer syntax of frame 1 into the instance
    metadata and refreshes the series metadata, also when frame 1 is not in the target syntax of
    this run. An error of the recovery puts the instance into the skip list and sets
    `process.exitCode` to 1 (`ALT-U-9`).
- **ALT-I-11** After the rename, `transcode` sets `AvailableTransferSyntaxUID` (and the file meta
  `TransferSyntaxUID`, when present) in the instance metadata. Then it calls `seriesSummary` with
  `{ force: true }`, so that the series metadata gets the new transfer syntax (`ALT-U-8`).

## Tests

- `frameRenditions.jest.mjs`: the rendition table and the option names (`ALT-I-1`).
- `boxFilter.jest.mjs`: the box average with true values, padding and label maps (`ALT-I-7`,
  `ALT-I-8`).
- Not in CI: the HTJ2K codestream of frame 1 starts with SOC and SIZ, and a decode of frame 1 of
  `htj2k/` and of `jls/` gives the same bytes as `frames/` (review of PR #130, item S6).
