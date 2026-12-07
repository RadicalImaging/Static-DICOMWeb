# Benchmark: DICOMweb metadata and federated metadata

Date: 2026-12-07. Federated format version 0.1 (`packages/federated-metadata`). The scripts are
in this directory, and the raw results are in [`results/`](results/).
This report gives the current results only.

## Summary

- **Two federated layouts.** *Split* keeps the de-identified content and the identity in separate
  files. *Single* (FED-U-18) is for a deployment that serves the original data. The client reads
  the series query first, and then the study, the patient and one file for each display set, in
  parallel.
- **Read time.** For a viewer pass over all frames (fetch, parse, get each frame, read 7
  attributes), both layouts are faster than DICOMweb, or the same, on all 14 studies. The single
  layout is the fastest on 13 of 14 studies: PET/CT takes 9.7 ms against 394 ms, and the enhanced
  multi-frame studies take 65 ms against 449 ms (106 ms with the split layout). The two WSI
  studies are about 2.9 and 9 times faster with both layouts.
- **Memory.** Both layouts use less heap on all 14 studies. With all frames kept, PET/CT
  uses 0.33 MB against 41 MB, and Mirax WSI uses 21 MB against 186 MB. The parsed documents alone
  are under 1 MB for every study except SEG and RTSTRUCT.
- **Files.** The single layout needs 2 files more than DICOMweb for each study (the study file and
  the patient file), and 1 more for each extra display set when a series splits (enhanced: +31
  files for 9 studies). It needs the same number of request rounds as DICOMweb. The split layout needs 2–3 times the
  files of DICOMweb. Neither layout is slower than DICOMweb by 25 ms or more.
- **No gain yet.** SEG and RTSTRUCT (rtsegs, ctrt) stay about the same size, because the contour
  data and the segment sequences are inline. The bulk-data form of a large sequence (proposal Q10)
  is the fix.
- **Lossless.** For each checked frame, the federated frame of each layout has the same attributes
  as `frameDataset` of the source instance, with a strict comparison, on all 14 studies.

Colour of a difference (a federated layout minus DICOMweb; lower is better for each measure):
🟢 federated is better, 🔴 federated is worse, ⚪ no difference: the absolute difference is
under 25 ms for a time, under 50 KB for a size (also the heap) or under 1 file, or the difference
is under 10 %. Each difference also shows the percentage.

## Method

| Item | Value |
| --- | --- |
| Source | 14 local test studies (the folder names are in the next section) |
| DICOMweb tree | `createdicomweb create` (Bun 1.4.5) |
| Federated output | Split: `federatedmetadata create --dicomdir <tree> --output <fed>`. Single: the same with `--layout single --output <single>` (Node 24.20.0) |
| Browser | Chromium 149.0.7827.55, headless, through playwright-core 1.56.1 |
| Server | Local Node HTTP server; the gzipped files go with `Content-Encoding: gzip`; HTTP/1.1; no network latency |
| Runs | 3 runs in a new page for each study and form; the tables give the median |

The Chrome test has three steps. The page keeps the state between the steps. The driver reads the
heap after each step, after two forced GCs, as the increase over the empty page with the bundle
loaded.

| Step | DICOMweb | Split | Single |
| --- | --- | --- | --- |
| Fetch | Round 1: the series query (`series/index.json`). Round 2: each series `metadata.gz`, in parallel. | Round 1: the view, the study document, the series index, the Patient Study object, the patient document. Round 2: each display set, each instance map, each series identity, in parallel. | Round 1: the series query (`federated/series.json`). Round 2: the study file, the patient file and each display-set file, in parallel. |
| Parse | `JSON.parse` of each file. | `JSON.parse` of each file. | `JSON.parse` of each file; the series query is parsed in the fetch step, because the fetch needs its links. |
| Viewer pass | `naturalizeDataset` (dcmjs 1.1.0) for each instance, and a `frameDataset` view for each frame of a multi-frame instance, as Cornerstone3D `combineFrameInstance` does. | `frameReader` for each display set, and `frame(i)` for each frame. | As split, with the display-set file, the series `document` of the series query, the study file and the patient file. |

In the viewer pass, the page reads 7 attributes from each frame: `SOPInstanceUID`,
`InstanceNumber`, `Rows`, `Columns`, `ImagePositionPatient`, `ImageOrientationPatient`,
`PixelSpacing`. The page keeps the frames, so the heap includes them.

The federated reader resolves the documents one time for each display set. A frame is a thin
`Proxy` over a view that holds the reader and the frame index. A property read decodes that one
attribute only, and the view keeps no copy of it (FED-I-18).

## Studies

| Study | Folder | Frames | Content |
| --- | --- | ---: | --- |
| petct | `06-24-1960-WB PETCT-99373` | 929 | CT and PET stacks |
| dwct | `diffusion-weighted-ct` | 518 | CT |
| 4727 | `4727-uncompressed` | 1 884 | MR, several series |
| skull | `2_skull_ct` | 304 | CT and SR |
| prostatex | `issue-27-prostatex` | 923 | MR, 55 series |
| us | `brokenUS` | 49 | US |
| rtsegs | `fortest_rtstruct_segs` | 676 | CT, PET, SEG, RTSTRUCT |
| ctrt | `ctrtstruct` | 129 | CT, RTSTRUCT |
| enhanced | `enhanceMultiframe` | 5 124 | 9 studies, enhanced multi-frame |
| perframe | `StudyWithPerFrameSOPInstance` | 318 | multi-frame |
| spect | `CardiacSPECT CardiacSPECT` | 1 734 | NM, 4 multi-frame instances |
| mammo | `mammo-gray-view` | 1 | one image |
| mirax | `Mirax2.2-3` | 456 588 | WSI, 11 levels, `DimensionOrganizationType` `3D`, per-frame functional groups |
| sm | `sm/2.25.3848…7695/SM_*` (the `jpegxl` copy is not used) | 861 923 | WSI, 3 slides, 14 instances, `TILED_FULL` |

## Results

### Download size (gzipped)

The bytes that a client downloads. DICOMweb: the series query and the series `metadata.gz`. Split: the `content/` and `identity/` files. Single: the series query, the study, the patient and the display-set files.

| Study | Frames | DICOMweb (KB) | Split (KB) | Split − DICOMweb | Single (KB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 485.5 | 51.0 | 🟢 −434.5 KB (−89 %) | 51.3 | 🟢 −434.2 KB (−89 %) |
| dwct | 518 | 552.3 | 117.9 | 🟢 −434.4 KB (−79 %) | 115.7 | 🟢 −436.5 KB (−79 %) |
| 4727 | 1 884 | 222.3 | 62.4 | 🟢 −159.9 KB (−72 %) | 60.9 | 🟢 −161.4 KB (−73 %) |
| skull | 304 | 34.3 | 16.3 | ⚪ −18.0 KB (−53 %) | 15.0 | ⚪ −19.2 KB (−56 %) |
| prostatex | 923 | 410.8 | 232.3 | 🟢 −178.4 KB (−43 %) | 220.5 | 🟢 −190.3 KB (−46 %) |
| us | 49 | 6.3 | 3.8 | ⚪ −2.5 KB (−39 %) | 3.4 | ⚪ −2.9 KB (−46 %) |
| rtsegs | 676 | 1 411.0 | 1 370.5 | ⚪ −40.5 KB (−3 %) | 1 383.7 | ⚪ −27.3 KB (−2 %) |
| ctrt | 129 | 593.6 | 515.3 | 🟢 −78.3 KB (−13 %) | 519.7 | 🟢 −73.9 KB (−12 %) |
| enhanced | 5 124 | 510.0 | 378.2 | 🟢 −131.9 KB (−26 %) | 348.7 | 🟢 −161.3 KB (−32 %) |
| perframe | 318 | 72.5 | 39.8 | ⚪ −32.7 KB (−45 %) | 37.6 | ⚪ −34.9 KB (−48 %) |
| spect | 1 734 | 6.1 | 10.0 | ⚪ +3.8 KB (+62 %) | 8.8 | ⚪ +2.6 KB (+43 %) |
| mammo | 1 | 12.2 | 14.4 | ⚪ +2.1 KB (+17 %) | 13.8 | ⚪ +1.6 KB (+13 %) |
| mirax | 456 588 | 1 720.7 | 3.6 | 🟢 −1 717.1 KB (−99.8 %) | 3.0 | 🟢 −1 717.7 KB (−99.8 %) |
| sm | 861 923 | 43.6 | 41.6 | ⚪ −2.0 KB (−5 %) | 40.3 | ⚪ −3.3 KB (−8 %) |

### JSON size (uncompressed)

The JSON text that the client parses.

| Study | Frames | DICOMweb (KB) | Split (KB) | Split − DICOMweb | Single (KB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 11 200 | 170 | 🟢 −11 031 KB (−98 %) | 169 | 🟢 −11 031 KB (−98 %) |
| dwct | 518 | 9 104 | 401 | 🟢 −8 703 KB (−96 %) | 402 | 🟢 −8 702 KB (−96 %) |
| 4727 | 1 884 | 8 301 | 141 | 🟢 −8 161 KB (−98 %) | 140 | 🟢 −8 161 KB (−98 %) |
| skull | 304 | 1 555 | 168 | 🟢 −1 386 KB (−89 %) | 167 | 🟢 −1 387 KB (−89 %) |
| prostatex | 923 | 9 064 | 692 | 🟢 −8 372 KB (−92 %) | 690 | 🟢 −8 375 KB (−92 %) |
| us | 49 | 223 | 26 | 🟢 −197 KB (−88 %) | 26 | 🟢 −197 KB (−88 %) |
| rtsegs | 676 | 9 862 | 7 624 | 🟢 −2 238 KB (−23 %) | 7 632 | 🟢 −2 230 KB (−23 %) |
| ctrt | 129 | 5 531 | 5 225 | ⚪ −306 KB (−6 %) | 5 229 | ⚪ −301 KB (−5 %) |
| enhanced | 5 124 | 10 821 | 1 758 | 🟢 −9 064 KB (−84 %) | 1 763 | 🟢 −9 058 KB (−84 %) |
| perframe | 318 | 1 485 | 111 | 🟢 −1 375 KB (−93 %) | 111 | 🟢 −1 374 KB (−93 %) |
| spect | 1 734 | 39 | 33 | ⚪ −6 KB (−15 %) | 32 | ⚪ −7 KB (−17 %) |
| mammo | 1 | 46 | 45 | ⚪ −1 KB (−3 %) | 44 | ⚪ −2 KB (−4 %) |
| mirax | 456 588 | 51 397 | 8 | 🟢 −51 389 KB (−99.99 %) | 7 | 🟢 −51 390 KB (−99.99 %) |
| sm | 861 923 | 228 | 120 | 🟢 −107 KB (−47 %) | 119 | 🟢 −108 KB (−48 %) |

### Number of files

The requests that a client makes. Each form needs two request rounds: DICOMweb and single read the series query first; split reads the view and the series index first.

| Study | Frames | DICOMweb (files) | Split (files) | Split − DICOMweb | Single (files) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 5 | 15 | 🔴 +10 files (+200 %) | 7 | 🔴 +2 files (+40 %) |
| dwct | 518 | 12 | 30 | 🔴 +18 files (+150 %) | 15 | 🔴 +3 files (+25 %) |
| 4727 | 1 884 | 7 | 19 | 🔴 +12 files (+171 %) | 9 | 🔴 +2 files (+29 %) |
| skull | 304 | 6 | 18 | 🔴 +12 files (+200 %) | 8 | 🔴 +2 files (+33 %) |
| prostatex | 923 | 56 | 117 | 🔴 +61 files (+109 %) | 58 | ⚪ +2 files (+4 %) |
| us | 49 | 2 | 8 | 🔴 +6 files (+300 %) | 4 | 🔴 +2 files (+100 %) |
| rtsegs | 676 | 9 | 25 | 🔴 +16 files (+178 %) | 11 | 🔴 +2 files (+22 %) |
| ctrt | 129 | 3 | 11 | 🔴 +8 files (+267 %) | 5 | 🔴 +2 files (+67 %) |
| enhanced | 5 124 | 68 | 207 | 🔴 +139 files (+204 %) | 99 | 🔴 +31 files (+46 %) |
| perframe | 318 | 6 | 16 | 🔴 +10 files (+167 %) | 8 | 🔴 +2 files (+33 %) |
| spect | 1 734 | 5 | 14 | 🔴 +9 files (+180 %) | 7 | 🔴 +2 files (+40 %) |
| mammo | 1 | 2 | 8 | 🔴 +6 files (+300 %) | 4 | 🔴 +2 files (+100 %) |
| mirax | 456 588 | 2 | 8 | 🔴 +6 files (+300 %) | 4 | 🔴 +2 files (+100 %) |
| sm | 861 923 | 4 | 12 | 🔴 +8 files (+200 %) | 6 | 🔴 +2 files (+50 %) |

### Documents ready: fetch and parse

Chrome, median of 3 runs. The fetch includes the gunzip by Chrome.

| Study | Frames | DICOMweb (ms) | Split (ms) | Split − DICOMweb | Single (ms) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 84.1 | 9.6 | 🟢 −74.5 ms (−89 %) | 7.1 | 🟢 −77.0 ms (−92 %) |
| dwct | 518 | 67.3 | 17.8 | 🟢 −49.5 ms (−74 %) | 13.0 | 🟢 −54.3 ms (−81 %) |
| 4727 | 1 884 | 55.7 | 9.5 | 🟢 −46.2 ms (−83 %) | 6.6 | 🟢 −49.1 ms (−88 %) |
| skull | 304 | 14.3 | 9.8 | ⚪ −4.5 ms (−31 %) | 6.8 | ⚪ −7.5 ms (−52 %) |
| prostatex | 923 | 79.6 | 48.3 | 🟢 −31.3 ms (−39 %) | 30.4 | 🟢 −49.2 ms (−62 %) |
| us | 49 | 4.1 | 7.2 | ⚪ +3.1 ms (+76 %) | 4.8 | ⚪ +0.7 ms (+17 %) |
| rtsegs | 676 | 60.0 | 59.9 | ⚪ −0.1 ms (−0.2 %) | 49.3 | ⚪ −10.7 ms (−18 %) |
| ctrt | 129 | 28.6 | 30.7 | ⚪ +2.1 ms (+7 %) | 28.4 | ⚪ −0.2 ms (−1 %) |
| enhanced | 5 124 | 108.4 | 94.1 | ⚪ −14.3 ms (−13 %) | 53.7 | 🟢 −54.7 ms (−50 %) |
| perframe | 318 | 15.8 | 9.3 | ⚪ −6.5 ms (−41 %) | 6.9 | ⚪ −8.9 ms (−56 %) |
| spect | 1 734 | 5.2 | 7.2 | ⚪ +2.0 ms (+38 %) | 6.1 | ⚪ +0.9 ms (+17 %) |
| mammo | 1 | 3.6 | 7.0 | ⚪ +3.4 ms (+94 %) | 5.5 | ⚪ +1.9 ms (+53 %) |
| mirax | 456 588 | 321.9 | 5.9 | 🟢 −316.0 ms (−98 %) | 4.3 | 🟢 −317.6 ms (−99 %) |
| sm | 861 923 | 5.2 | 7.5 | ⚪ +2.3 ms (+44 %) | 6.0 | ⚪ +0.8 ms (+15 %) |

### Viewer pass: get each frame and read 7 attributes

Chrome, median of 3 runs. Starts from the parsed documents.

| Study | Frames | DICOMweb (ms) | Split (ms) | Split − DICOMweb | Single (ms) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 309.9 | 2.4 | 🟢 −307.5 ms (−99 %) | 2.6 | 🟢 −307.3 ms (−99 %) |
| dwct | 518 | 291.7 | 3.6 | 🟢 −288.1 ms (−99 %) | 3.3 | 🟢 −288.4 ms (−99 %) |
| 4727 | 1 884 | 87.0 | 3.1 | 🟢 −83.9 ms (−96 %) | 3.0 | 🟢 −84.0 ms (−97 %) |
| skull | 304 | 28.3 | 1.6 | 🟢 −26.7 ms (−94 %) | 1.4 | 🟢 −26.9 ms (−95 %) |
| prostatex | 923 | 146.9 | 5.2 | 🟢 −141.7 ms (−96 %) | 5.1 | 🟢 −141.8 ms (−97 %) |
| us | 49 | 10.7 | 0.6 | ⚪ −10.1 ms (−94 %) | 0.6 | ⚪ −10.1 ms (−94 %) |
| rtsegs | 676 | 51.5 | 2.3 | 🟢 −49.2 ms (−96 %) | 2.0 | 🟢 −49.5 ms (−96 %) |
| ctrt | 129 | 8.4 | 0.8 | ⚪ −7.6 ms (−90 %) | 0.8 | ⚪ −7.6 ms (−90 %) |
| enhanced | 5 124 | 340.6 | 11.8 | 🟢 −328.8 ms (−97 %) | 11.1 | 🟢 −329.5 ms (−97 %) |
| perframe | 318 | 62.1 | 2.1 | 🟢 −60.0 ms (−97 %) | 2.1 | 🟢 −60.0 ms (−97 %) |
| spect | 1 734 | 4.7 | 1.6 | ⚪ −3.1 ms (−66 %) | 1.7 | ⚪ −3.0 ms (−64 %) |
| mammo | 1 | 2.9 | 0.5 | ⚪ −2.4 ms (−83 %) | 0.6 | ⚪ −2.3 ms (−79 %) |
| mirax | 456 588 | 1 267.2 | 170.5 | 🟢 −1 096.7 ms (−87 %) | 174.4 | 🟢 −1 092.8 ms (−86 %) |
| sm | 861 923 | 1 029.0 | 349.4 | 🟢 −679.6 ms (−66 %) | 346.0 | 🟢 −683.0 ms (−66 %) |

### Total: documents ready and viewer pass

Chrome, median of 3 runs.

| Study | Frames | DICOMweb (ms) | Split (ms) | Split − DICOMweb | Single (ms) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 394.0 | 12.0 | 🟢 −382.0 ms (−97 %) | 9.7 | 🟢 −384.3 ms (−98 %) |
| dwct | 518 | 359.0 | 21.4 | 🟢 −337.6 ms (−94 %) | 16.3 | 🟢 −342.7 ms (−95 %) |
| 4727 | 1 884 | 142.7 | 12.6 | 🟢 −130.1 ms (−91 %) | 9.6 | 🟢 −133.1 ms (−93 %) |
| skull | 304 | 42.6 | 11.4 | 🟢 −31.2 ms (−73 %) | 8.2 | 🟢 −34.4 ms (−81 %) |
| prostatex | 923 | 226.5 | 53.5 | 🟢 −173.0 ms (−76 %) | 35.5 | 🟢 −191.0 ms (−84 %) |
| us | 49 | 14.8 | 7.8 | ⚪ −7.0 ms (−47 %) | 5.4 | ⚪ −9.4 ms (−64 %) |
| rtsegs | 676 | 111.5 | 62.2 | 🟢 −49.3 ms (−44 %) | 51.3 | 🟢 −60.2 ms (−54 %) |
| ctrt | 129 | 37.0 | 31.5 | ⚪ −5.5 ms (−15 %) | 29.2 | ⚪ −7.8 ms (−21 %) |
| enhanced | 5 124 | 449.0 | 105.9 | 🟢 −343.1 ms (−76 %) | 64.8 | 🟢 −384.2 ms (−86 %) |
| perframe | 318 | 77.9 | 11.4 | 🟢 −66.5 ms (−85 %) | 9.0 | 🟢 −68.9 ms (−88 %) |
| spect | 1 734 | 9.9 | 8.8 | ⚪ −1.1 ms (−11 %) | 7.8 | ⚪ −2.1 ms (−21 %) |
| mammo | 1 | 6.5 | 7.5 | ⚪ +1.0 ms (+15 %) | 6.1 | ⚪ −0.4 ms (−6 %) |
| mirax | 456 588 | 1 589.1 | 176.4 | 🟢 −1 412.7 ms (−89 %) | 178.7 | 🟢 −1 410.4 ms (−89 %) |
| sm | 861 923 | 1 034.2 | 356.9 | 🟢 −677.3 ms (−65 %) | 352.0 | 🟢 −682.2 ms (−66 %) |

### Heap of the parsed documents

Chrome JS heap after GC, over the empty page: the parsed JSON before the viewer pass.

| Study | Frames | DICOMweb (MB) | Split (MB) | Split − DICOMweb | Single (MB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 19.71 | 0.25 | 🟢 −19.46 MB (−99 %) | 0.25 | 🟢 −19.46 MB (−99 %) |
| dwct | 518 | 10.72 | 0.51 | 🟢 −10.21 MB (−95 %) | 0.51 | 🟢 −10.21 MB (−95 %) |
| 4727 | 1 884 | 11.09 | 0.22 | 🟢 −10.87 MB (−98 %) | 0.22 | 🟢 −10.87 MB (−98 %) |
| skull | 304 | 2.17 | 0.21 | 🟢 −1.96 MB (−90 %) | 0.21 | 🟢 −1.96 MB (−90 %) |
| prostatex | 923 | 13.45 | 0.69 | 🟢 −12.76 MB (−95 %) | 0.68 | 🟢 −12.77 MB (−95 %) |
| us | 49 | 0.29 | 0.06 | 🟢 −0.23 MB (−79 %) | 0.06 | 🟢 −0.23 MB (−78 %) |
| rtsegs | 676 | 11.68 | 8.29 | 🟢 −3.39 MB (−29 %) | 8.30 | 🟢 −3.38 MB (−29 %) |
| ctrt | 129 | 5.63 | 5.17 | ⚪ −0.46 MB (−8 %) | 5.17 | ⚪ −0.46 MB (−8 %) |
| enhanced | 5 124 | 16.39 | 1.96 | 🟢 −14.42 MB (−88 %) | 1.96 | 🟢 −14.43 MB (−88 %) |
| perframe | 318 | 2.34 | 0.19 | 🟢 −2.16 MB (−92 %) | 0.18 | 🟢 −2.16 MB (−92 %) |
| spect | 1 734 | 0.09 | 0.08 | ⚪ −0.01 MB (−12 %) | 0.08 | ⚪ −0.01 MB (−15 %) |
| mammo | 1 | 0.09 | 0.09 | ⚪ +0.01 MB (+6 %) | 0.09 | ⚪ +0.01 MB (+8 %) |
| mirax | 456 588 | 80.20 | 0.05 | 🟢 −80.15 MB (−99.9 %) | 0.05 | 🟢 −80.15 MB (−99.9 %) |
| sm | 861 923 | 0.33 | 0.16 | 🟢 −0.16 MB (−50 %) | 0.16 | 🟢 −0.17 MB (−51 %) |

### Heap with all frames

Chrome JS heap after GC, over the empty page, after the viewer pass. The page keeps each frame: DICOMweb the naturalized instances and `frameDataset` views; federated the readers and the frame proxies.

| Study | Frames | DICOMweb (MB) | Split (MB) | Split − DICOMweb | Single (MB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 41.27 | 0.33 | 🟢 −40.94 MB (−99 %) | 0.33 | 🟢 −40.94 MB (−99 %) |
| dwct | 518 | 39.68 | 0.62 | 🟢 −39.06 MB (−98 %) | 0.59 | 🟢 −39.09 MB (−99 %) |
| 4727 | 1 884 | 10.91 | 0.34 | 🟢 −10.57 MB (−97 %) | 0.35 | 🟢 −10.57 MB (−97 %) |
| skull | 304 | 2.44 | 0.26 | 🟢 −2.18 MB (−89 %) | 0.27 | 🟢 −2.17 MB (−89 %) |
| prostatex | 923 | 15.56 | 0.92 | 🟢 −14.64 MB (−94 %) | 0.92 | 🟢 −14.64 MB (−94 %) |
| us | 49 | 0.67 | 0.09 | 🟢 −0.58 MB (−86 %) | 0.10 | 🟢 −0.56 MB (−84 %) |
| rtsegs | 676 | 12.27 | 8.35 | 🟢 −3.91 MB (−32 %) | 8.37 | 🟢 −3.90 MB (−32 %) |
| ctrt | 129 | 5.66 | 5.20 | ⚪ −0.46 MB (−8 %) | 5.21 | ⚪ −0.46 MB (−8 %) |
| enhanced | 5 124 | 36.12 | 2.40 | 🟢 −33.72 MB (−93 %) | 2.41 | 🟢 −33.71 MB (−93 %) |
| perframe | 318 | 5.81 | 0.23 | 🟢 −5.58 MB (−96 %) | 0.24 | 🟢 −5.58 MB (−96 %) |
| spect | 1 734 | 0.45 | 0.20 | 🟢 −0.26 MB (−57 %) | 0.20 | 🟢 −0.25 MB (−56 %) |
| mammo | 1 | 0.15 | 0.11 | ⚪ −0.04 MB (−27 %) | 0.11 | ⚪ −0.04 MB (−25 %) |
| mirax | 456 588 | 185.86 | 21.48 | 🟢 −164.38 MB (−88 %) | 21.48 | 🟢 −164.38 MB (−88 %) |
| sm | 861 923 | 146.66 | 40.89 | 🟢 −105.76 MB (−72 %) | 40.90 | 🟢 −105.76 MB (−72 %) |

## Lossless check

A script compares the in-memory output (`federateStudy(instances, { uids: 'original' })`) against
the source. For each checked frame, it reads `frameReader(displaySet, instanceMap, seriesIdentity,
study, patientStudy, patient).frame(i)` and compares each attribute with `frameDataset(source,
frameNumber)` of dcmjs. The comparison is strict: `null` and absent differ, and a frame must have no
extra attribute. The attributes that the writer drops (`PixelData`, `AvailableTransferSyntaxUID`,
the functional group sequences) are not compared, and nor is the order of the elements of a
private block.

For the single layout, the script reads `frameReader(displaySetFile, seriesEntry.document,
studyFile, patientFile).frame(i)` (`SINGLE=1`).

| Studies | Frames checked: split | Frames checked: single | Differences |
| --- | --- | --- | ---: |
| The 12 studies other than WSI | each frame | each frame | 0 |
| mirax | 5 019 of 456 588 (a spread, with the first and the last frame of each display set) | 5 019 | 0 |
| sm | 15 512 of 861 923 | 3 044 | 0 |

Not covered:

- The content-UID mode, where the UIDs differ from the source on purpose.
- A patient with more than one study: a frame of an older study gets the patient attributes of the
  newest study (open state of FED-U-3).

## Limits

- One machine and a local server. A real network adds one round-trip time for each request round:
  two rounds for each form.
- In sm, the federated side reads 3 values more than DICOMweb. The 3 thumbnails are single-frame
  instances, so the DICOMweb side uses the instance itself, and their `PixelSpacing` stays in the
  shared functional groups.
- A client that enumerates a frame (`for...in`, `Object.keys`, `JSON.stringify`) decodes each
  attribute of the frame, and loses most of the gain of the lazy reader.

## Reproduce

Set `FEDBENCH` to a work directory. Each dataset gets a subdirectory with the DICOMweb tree
(`dicomweb/`), the split layout (`fed/`) and the single layout (`single/`). The commands run from
the repository root.

```bash
export FEDBENCH=/path/to/fedbench
B=packages/federated-metadata/benchmark

# Build the DICOMweb tree and the two federated layouts of one dataset.
$B/run.sh petct "/path/to/06-24-1960-WB PETCT-99373"

# Bundle dcmjs and the federated reader for the page.
bun build $B/entry.mjs --target browser --outfile $FEDBENCH/bundle.js

# Chrome benchmark, 3 runs of each dataset: writes $FEDBENCH/results.json.
# PLAYWRIGHT: the playwright-core module (default 'playwright-core'); CHROME: a Chromium executable.
node --max-old-space-size=16000 $B/driver.cjs 3

# Sizes: writes $FEDBENCH/gztime.json.
node $B/gztime.cjs

# The tables of this report, from results.json and gztime.json (default: $B/results/).
node $B/tables.cjs $FEDBENCH > tables.md

# Lossless check: each frame, or a spread of 5000 frames for each display set.
node $B/verify.mjs petct
node --max-old-space-size=16000 $B/verify.mjs sm 5000
SINGLE=1 node $B/verify.mjs petct
```
