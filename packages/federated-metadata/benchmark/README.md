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
  layout is the fastest on 13 of 14 studies: PET/CT takes 9.0 ms against 391 ms, and the enhanced
  multi-frame studies take 55 ms against 400 ms (88 ms with the split layout). The two WSI
  studies are about 2.9 and 9 times faster with both layouts.
- **Memory.** With all frames kept, both layouts use less heap than DICOMweb on all 14 studies.
  PET/CT uses 0.33 MB against 41 MB, and Mirax WSI uses 21 MB against 186 MB. The parsed
  documents alone are under 1 MB for each study except SEG and RTSTRUCT (rtsegs, ctrt) and the
  enhanced multi-frame studies (2 MB). For the smallest studies (spect, mammo), the parsed
  documents are about the same as DICOMweb.
- **Files.** The single layout needs 2 files more than DICOMweb for each study (the study file and
  the patient file), and 1 more for each extra display set when a series splits (enhanced: +31
  files for 9 studies). It needs two request rounds, the same as DICOMweb. The split layout
  needs 2–3 times the files of DICOMweb, and three request rounds. Neither layout is slower than
  DICOMweb by 25 ms or more.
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
| Fetch | Round 1: the series query (`series/index.json`). Round 2: each series `metadata.gz`, in parallel. | Round 1: the study document of the profile, which links the content and the patient. Round 2: the view, the series index, the Patient Study object, the patient document. Round 3: each display set, each instance map, each series identity, in parallel. | Round 1: the series query (`federated/series.json`). Round 2: the study file, the patient file and each display-set file, in parallel. |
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
| petct | 929 | 485.5 | 51.2 | 🟢 −434.3 KB (−89 %) | 51.3 | 🟢 −434.2 KB (−89 %) |
| dwct | 518 | 552.3 | 118.1 | 🟢 −434.2 KB (−79 %) | 115.8 | 🟢 −436.5 KB (−79 %) |
| 4727 | 1 884 | 222.3 | 62.6 | 🟢 −159.7 KB (−72 %) | 60.9 | 🟢 −161.4 KB (−73 %) |
| skull | 304 | 34.3 | 16.6 | ⚪ −17.7 KB (−52 %) | 15.1 | ⚪ −19.2 KB (−56 %) |
| prostatex | 923 | 410.8 | 232.5 | 🟢 −178.3 KB (−43 %) | 220.8 | 🟢 −190.0 KB (−46 %) |
| us | 49 | 6.3 | 4.0 | ⚪ −2.3 KB (−37 %) | 3.4 | ⚪ −2.9 KB (−46 %) |
| rtsegs | 676 | 1 411.0 | 1 370.8 | ⚪ −40.2 KB (−3 %) | 1 383.8 | ⚪ −27.2 KB (−2 %) |
| ctrt | 129 | 593.6 | 515.3 | 🟢 −78.3 KB (−13 %) | 519.7 | 🟢 −73.9 KB (−12 %) |
| enhanced | 5 124 | 510.0 | 379.9 | 🟢 −130.1 KB (−26 %) | 349.2 | 🟢 −160.9 KB (−32 %) |
| perframe | 318 | 72.5 | 39.9 | ⚪ −32.6 KB (−45 %) | 37.6 | ⚪ −34.8 KB (−48 %) |
| spect | 1 734 | 6.1 | 10.1 | ⚪ +4.0 KB (+64 %) | 8.8 | ⚪ +2.6 KB (+43 %) |
| mammo | 1 | 12.2 | 14.5 | ⚪ +2.3 KB (+19 %) | 13.8 | ⚪ +1.6 KB (+13 %) |
| mirax | 456 588 | 1 720.7 | 3.7 | 🟢 −1 717.0 KB (−99.8 %) | 3.0 | 🟢 −1 717.7 KB (−99.8 %) |
| sm | 861 923 | 43.6 | 41.8 | ⚪ −1.9 KB (−4 %) | 40.3 | ⚪ −3.3 KB (−8 %) |

### JSON size (uncompressed)

The JSON text that the client parses.

| Study | Frames | DICOMweb (KB) | Split (KB) | Split − DICOMweb | Single (KB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 11 200 | 170 | 🟢 −11 030 KB (−98 %) | 169 | 🟢 −11 031 KB (−98 %) |
| dwct | 518 | 9 104 | 401 | 🟢 −8 702 KB (−96 %) | 403 | 🟢 −8 701 KB (−96 %) |
| 4727 | 1 884 | 8 301 | 141 | 🟢 −8 160 KB (−98 %) | 141 | 🟢 −8 161 KB (−98 %) |
| skull | 304 | 1 555 | 169 | 🟢 −1 386 KB (−89 %) | 168 | 🟢 −1 387 KB (−89 %) |
| prostatex | 923 | 9 064 | 693 | 🟢 −8 372 KB (−92 %) | 694 | 🟢 −8 370 KB (−92 %) |
| us | 49 | 223 | 26 | 🟢 −197 KB (−88 %) | 26 | 🟢 −197 KB (−88 %) |
| rtsegs | 676 | 9 862 | 7 625 | 🟢 −2 237 KB (−23 %) | 7 633 | 🟢 −2 229 KB (−23 %) |
| ctrt | 129 | 5 531 | 5 225 | ⚪ −306 KB (−6 %) | 5 230 | ⚪ −301 KB (−5 %) |
| enhanced | 5 124 | 10 821 | 1 761 | 🟢 −9 061 KB (−84 %) | 1 769 | 🟢 −9 053 KB (−84 %) |
| perframe | 318 | 1 485 | 111 | 🟢 −1 374 KB (−93 %) | 111 | 🟢 −1 374 KB (−93 %) |
| spect | 1 734 | 39 | 33 | ⚪ −6 KB (−14 %) | 33 | ⚪ −6 KB (−16 %) |
| mammo | 1 | 46 | 45 | ⚪ −1 KB (−2 %) | 44 | ⚪ −2 KB (−3 %) |
| mirax | 456 588 | 51 397 | 8 | 🟢 −51 389 KB (−99.98 %) | 7 | 🟢 −51 390 KB (−99.99 %) |
| sm | 861 923 | 228 | 121 | 🟢 −107 KB (−47 %) | 120 | 🟢 −108 KB (−47 %) |

### Number of files

The requests that a client makes. DICOMweb and single need two request rounds: the series query first. Split needs three: the study document, then the view and the series index, then the display sets.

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
| petct | 929 | 84.7 | 10.2 | 🟢 −74.5 ms (−88 %) | 6.5 | 🟢 −78.2 ms (−92 %) |
| dwct | 518 | 56.8 | 15.6 | 🟢 −41.2 ms (−73 %) | 10.6 | 🟢 −46.2 ms (−81 %) |
| 4727 | 1 884 | 52.3 | 10.4 | 🟢 −41.9 ms (−80 %) | 6.5 | 🟢 −45.8 ms (−88 %) |
| skull | 304 | 13.4 | 10.4 | ⚪ −3.0 ms (−22 %) | 6.5 | ⚪ −6.9 ms (−51 %) |
| prostatex | 923 | 71.1 | 44.6 | 🟢 −26.5 ms (−37 %) | 25.2 | 🟢 −45.9 ms (−65 %) |
| us | 49 | 3.8 | 5.9 | ⚪ +2.1 ms (+55 %) | 4.3 | ⚪ +0.5 ms (+13 %) |
| rtsegs | 676 | 56.8 | 51.8 | ⚪ −5.0 ms (−9 %) | 48.0 | ⚪ −8.8 ms (−15 %) |
| ctrt | 129 | 29.5 | 28.5 | ⚪ −1.0 ms (−3 %) | 28.3 | ⚪ −1.2 ms (−4 %) |
| enhanced | 5 124 | 92.5 | 77.7 | ⚪ −14.8 ms (−16 %) | 44.6 | 🟢 −47.9 ms (−52 %) |
| perframe | 318 | 14.6 | 9.6 | ⚪ −5.0 ms (−34 %) | 6.4 | ⚪ −8.2 ms (−56 %) |
| spect | 1 734 | 4.6 | 8.2 | ⚪ +3.6 ms (+78 %) | 5.3 | ⚪ +0.7 ms (+15 %) |
| mammo | 1 | 2.9 | 6.1 | ⚪ +3.2 ms (+110 %) | 4.2 | ⚪ +1.3 ms (+45 %) |
| mirax | 456 588 | 295.3 | 5.8 | 🟢 −289.5 ms (−98 %) | 4.1 | 🟢 −291.2 ms (−99 %) |
| sm | 861 923 | 5.3 | 7.8 | ⚪ +2.5 ms (+47 %) | 5.5 | ⚪ +0.2 ms (+4 %) |

### Viewer pass: get each frame and read 7 attributes

Chrome, median of 3 runs. Starts from the parsed documents.

| Study | Frames | DICOMweb (ms) | Split (ms) | Split − DICOMweb | Single (ms) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 306.6 | 2.4 | 🟢 −304.2 ms (−99 %) | 2.5 | 🟢 −304.1 ms (−99 %) |
| dwct | 518 | 262.6 | 3.4 | 🟢 −259.2 ms (−99 %) | 3.1 | 🟢 −259.5 ms (−99 %) |
| 4727 | 1 884 | 81.0 | 3.1 | 🟢 −77.9 ms (−96 %) | 2.9 | 🟢 −78.1 ms (−96 %) |
| skull | 304 | 28.7 | 1.5 | 🟢 −27.2 ms (−95 %) | 1.5 | 🟢 −27.2 ms (−95 %) |
| prostatex | 923 | 146.4 | 5.0 | 🟢 −141.4 ms (−97 %) | 4.9 | 🟢 −141.5 ms (−97 %) |
| us | 49 | 10.5 | 0.6 | ⚪ −9.9 ms (−94 %) | 0.6 | ⚪ −9.9 ms (−94 %) |
| rtsegs | 676 | 52.5 | 2.1 | 🟢 −50.4 ms (−96 %) | 2.1 | 🟢 −50.4 ms (−96 %) |
| ctrt | 129 | 8.4 | 0.8 | ⚪ −7.6 ms (−90 %) | 0.8 | ⚪ −7.6 ms (−90 %) |
| enhanced | 5 124 | 307.9 | 10.1 | 🟢 −297.8 ms (−97 %) | 10.7 | 🟢 −297.2 ms (−97 %) |
| perframe | 318 | 57.9 | 2.1 | 🟢 −55.8 ms (−96 %) | 1.9 | 🟢 −56.0 ms (−97 %) |
| spect | 1 734 | 4.4 | 1.6 | ⚪ −2.8 ms (−64 %) | 1.7 | ⚪ −2.7 ms (−61 %) |
| mammo | 1 | 2.8 | 0.5 | ⚪ −2.3 ms (−82 %) | 0.5 | ⚪ −2.3 ms (−82 %) |
| mirax | 456 588 | 1 188.4 | 158.9 | 🟢 −1 029.5 ms (−87 %) | 159.2 | 🟢 −1 029.2 ms (−87 %) |
| sm | 861 923 | 951.1 | 324.3 | 🟢 −626.8 ms (−66 %) | 328.9 | 🟢 −622.2 ms (−65 %) |

### Total: documents ready and viewer pass

Chrome, median of 3 runs.

| Study | Frames | DICOMweb (ms) | Split (ms) | Split − DICOMweb | Single (ms) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 391.3 | 12.6 | 🟢 −378.7 ms (−97 %) | 9.0 | 🟢 −382.3 ms (−98 %) |
| dwct | 518 | 319.4 | 19.0 | 🟢 −300.4 ms (−94 %) | 13.7 | 🟢 −305.7 ms (−96 %) |
| 4727 | 1 884 | 133.3 | 13.5 | 🟢 −119.8 ms (−90 %) | 9.4 | 🟢 −123.9 ms (−93 %) |
| skull | 304 | 42.1 | 11.9 | 🟢 −30.2 ms (−72 %) | 8.0 | 🟢 −34.1 ms (−81 %) |
| prostatex | 923 | 217.5 | 49.6 | 🟢 −167.9 ms (−77 %) | 30.1 | 🟢 −187.4 ms (−86 %) |
| us | 49 | 14.3 | 6.5 | ⚪ −7.8 ms (−55 %) | 4.9 | ⚪ −9.4 ms (−66 %) |
| rtsegs | 676 | 109.3 | 53.9 | 🟢 −55.4 ms (−51 %) | 50.1 | 🟢 −59.2 ms (−54 %) |
| ctrt | 129 | 37.9 | 29.3 | ⚪ −8.6 ms (−23 %) | 29.1 | ⚪ −8.8 ms (−23 %) |
| enhanced | 5 124 | 400.4 | 87.8 | 🟢 −312.6 ms (−78 %) | 55.3 | 🟢 −345.1 ms (−86 %) |
| perframe | 318 | 72.5 | 11.7 | 🟢 −60.8 ms (−84 %) | 8.3 | 🟢 −64.2 ms (−89 %) |
| spect | 1 734 | 9.0 | 9.8 | ⚪ +0.8 ms (+9 %) | 7.0 | ⚪ −2.0 ms (−22 %) |
| mammo | 1 | 5.7 | 6.6 | ⚪ +0.9 ms (+16 %) | 4.7 | ⚪ −1.0 ms (−18 %) |
| mirax | 456 588 | 1 483.7 | 164.7 | 🟢 −1 319.0 ms (−89 %) | 163.3 | 🟢 −1 320.4 ms (−89 %) |
| sm | 861 923 | 956.4 | 332.1 | 🟢 −624.3 ms (−65 %) | 334.4 | 🟢 −622.0 ms (−65 %) |

### Heap of the parsed documents

Chrome JS heap after GC, over the empty page: the parsed JSON before the viewer pass.

| Study | Frames | DICOMweb (MB) | Split (MB) | Split − DICOMweb | Single (MB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 19.71 | 0.25 | 🟢 −19.45 MB (−99 %) | 0.25 | 🟢 −19.46 MB (−99 %) |
| dwct | 518 | 10.72 | 0.52 | 🟢 −10.21 MB (−95 %) | 0.51 | 🟢 −10.21 MB (−95 %) |
| 4727 | 1 884 | 11.09 | 0.22 | 🟢 −10.87 MB (−98 %) | 0.22 | 🟢 −10.87 MB (−98 %) |
| skull | 304 | 2.17 | 0.22 | 🟢 −1.95 MB (−90 %) | 0.21 | 🟢 −1.96 MB (−90 %) |
| prostatex | 923 | 13.45 | 0.69 | 🟢 −12.76 MB (−95 %) | 0.68 | 🟢 −12.77 MB (−95 %) |
| us | 49 | 0.29 | 0.06 | 🟢 −0.23 MB (−78 %) | 0.06 | 🟢 −0.23 MB (−78 %) |
| rtsegs | 676 | 11.68 | 8.29 | 🟢 −3.39 MB (−29 %) | 8.30 | 🟢 −3.38 MB (−29 %) |
| ctrt | 129 | 5.63 | 5.17 | ⚪ −0.46 MB (−8 %) | 5.17 | ⚪ −0.46 MB (−8 %) |
| enhanced | 5 124 | 16.39 | 1.97 | 🟢 −14.42 MB (−88 %) | 1.97 | 🟢 −14.42 MB (−88 %) |
| perframe | 318 | 2.34 | 0.19 | 🟢 −2.15 MB (−92 %) | 0.18 | 🟢 −2.16 MB (−92 %) |
| spect | 1 734 | 0.09 | 0.09 | ⚪ −0.01 MB (−8 %) | 0.08 | ⚪ −0.01 MB (−15 %) |
| mammo | 1 | 0.09 | 0.10 | ⚪ +0.01 MB (+9 %) | 0.09 | ⚪ +0.01 MB (+8 %) |
| mirax | 456 588 | 80.20 | 0.05 | 🟢 −80.15 MB (−99.9 %) | 0.05 | 🟢 −80.15 MB (−99.9 %) |
| sm | 861 923 | 0.33 | 0.17 | 🟢 −0.16 MB (−49 %) | 0.16 | 🟢 −0.17 MB (−51 %) |

### Heap with all frames

Chrome JS heap after GC, over the empty page, after the viewer pass. The page keeps each frame: DICOMweb the naturalized instances and `frameDataset` views; federated the readers and the frame proxies.

| Study | Frames | DICOMweb (MB) | Split (MB) | Split − DICOMweb | Single (MB) | Single − DICOMweb |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| petct | 929 | 41.26 | 0.33 | 🟢 −40.93 MB (−99 %) | 0.33 | 🟢 −40.93 MB (−99 %) |
| dwct | 518 | 39.69 | 0.59 | 🟢 −39.09 MB (−99 %) | 0.59 | 🟢 −39.09 MB (−99 %) |
| 4727 | 1 884 | 10.91 | 0.35 | 🟢 −10.57 MB (−97 %) | 0.35 | 🟢 −10.57 MB (−97 %) |
| skull | 304 | 2.44 | 0.27 | 🟢 −2.17 MB (−89 %) | 0.27 | 🟢 −2.17 MB (−89 %) |
| prostatex | 923 | 15.56 | 0.89 | 🟢 −14.67 MB (−94 %) | 0.89 | 🟢 −14.67 MB (−94 %) |
| us | 49 | 0.67 | 0.09 | 🟢 −0.57 MB (−86 %) | 0.11 | 🟢 −0.56 MB (−84 %) |
| rtsegs | 676 | 12.27 | 8.36 | 🟢 −3.91 MB (−32 %) | 8.37 | 🟢 −3.90 MB (−32 %) |
| ctrt | 129 | 5.66 | 5.20 | ⚪ −0.46 MB (−8 %) | 5.21 | ⚪ −0.46 MB (−8 %) |
| enhanced | 5 124 | 36.12 | 2.38 | 🟢 −33.75 MB (−93 %) | 2.38 | 🟢 −33.74 MB (−93 %) |
| perframe | 318 | 5.82 | 0.24 | 🟢 −5.58 MB (−96 %) | 0.24 | 🟢 −5.58 MB (−96 %) |
| spect | 1 734 | 0.45 | 0.20 | 🟢 −0.25 MB (−56 %) | 0.20 | 🟢 −0.25 MB (−56 %) |
| mammo | 1 | 0.15 | 0.11 | ⚪ −0.04 MB (−25 %) | 0.11 | ⚪ −0.04 MB (−25 %) |
| mirax | 456 588 | 185.86 | 21.48 | 🟢 −164.38 MB (−88 %) | 21.48 | 🟢 −164.38 MB (−88 %) |
| sm | 861 923 | 146.66 | 40.90 | 🟢 −105.76 MB (−72 %) | 40.90 | 🟢 −105.76 MB (−72 %) |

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
| mirax | 5 019 of 456 588 (a spread of up to 5 000 frames, with the first and the last frame of each display set) | 5 019 | 0 |
| sm | 15 512 of 861 923 (the same spread) | 15 512 | 0 |

Not covered:

- The content-UID mode, where the UIDs differ from the source on purpose.
- A patient with more than one study: a frame of an older study gets the patient attributes of the
  newest study (open state of FED-U-3).

## Limits

- One machine and a local server. A real network adds one round-trip time for each request round:
  two rounds for DICOMweb and for the single layout, three for the split layout.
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
