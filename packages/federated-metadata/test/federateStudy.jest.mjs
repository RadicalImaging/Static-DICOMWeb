import { federateStudy, frameAt, frameReader, valueAt } from '../lib/index.mjs';

const STUDY = '1.2.840.99.1';
const CT = '1.2.840.99.1.1';
const ENHANCED = '1.2.840.99.1.2';
const ROOT = '2.25.1234';
const OUTSIDE = '1.2.840.99.2.1.1';

const common = {
  StudyInstanceUID: STUDY,
  StudyDate: '20261103',
  StudyTime: '101200',
  AccessionNumber: 'A123',
  PatientName: [{ Alphabetic: 'Doe^Jane' }],
  PatientID: 'MRN-12345',
  IssuerOfPatientID: 'HOSPITAL-A',
  PatientBirthDate: '19700412',
  PatientSex: 'F',
  PatientAge: '056Y',
  InstitutionName: 'General Hospital',
  StationName: 'CT01',
  Manufacturer: 'ACME',
};

function ctInstance(n, type, z) {
  return {
    ...common,
    SOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
    SOPInstanceUID: `${CT}.${n}`,
    SeriesInstanceUID: CT,
    SeriesNumber: 1,
    Modality: 'CT',
    InstanceNumber: n,
    ImageType: ['ORIGINAL', 'PRIMARY', type],
    Rows: 512,
    Columns: 512,
    PixelSpacing: [0.703, 0.703],
    ImageOrientationPatient: type === 'LOCALIZER' ? [1, 0, 0, 0, 0, -1] : [1, 0, 0, 0, 1, 0],
    ImagePositionPatient: [-180, -180, z],
    FrameOfReferenceUID: `${CT}.99`,
    ...(type === 'AXIAL' && n === 5
      ? {
          ReferencedImageSequence: [
            {
              ReferencedSOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
              ReferencedSOPInstanceUID: `${CT}.1`,
            },
          ],
          ReferencedSeriesSequence: [{ SeriesInstanceUID: CT }],
          SourceImageSequence: [
            {
              ReferencedSOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
              ReferencedSOPInstanceUID: OUTSIDE,
            },
          ],
        }
      : {}),
  };
}

function enhancedInstance() {
  return {
    ...common,
    SOPClassUID: '1.2.840.10008.5.1.4.1.1.2.1',
    SOPInstanceUID: `${ENHANCED}.1`,
    SeriesInstanceUID: ENHANCED,
    SeriesNumber: 2,
    Modality: 'CT',
    InstanceNumber: 1,
    ImageType: ['ORIGINAL', 'PRIMARY', 'VOLUME'],
    Rows: 256,
    Columns: 256,
    NumberOfFrames: 3,
    SharedFunctionalGroupsSequence: [
      {
        PixelMeasuresSequence: [{ PixelSpacing: [1, 1], SliceThickness: 2 }],
        PlaneOrientationSequence: [{ ImageOrientationPatient: [1, 0, 0, 0, 1, 0] }],
      },
    ],
    PerFrameFunctionalGroupsSequence: [0, 1, 2].map(i => ({
      PlanePositionSequence: [{ ImagePositionPatient: [-128, -128, -2 * i] }],
    })),
  };
}

const study = () => [
  ctInstance(1, 'LOCALIZER', 0),
  ctInstance(2, 'LOCALIZER', 0),
  ...[3, 4, 5, 6].map(n => ctInstance(n, 'AXIAL', -2.5 * n)),
  enhancedInstance(),
];

const documentsUnder = (files, prefix) =>
  [...files].filter(([path]) => path.startsWith(prefix)).map(([, doc]) => JSON.stringify(doc));

describe('federateStudy', () => {
  const { files, patientKey } = federateStudy(study(), {
    root: ROOT,
    study: 7,
    patientSalt: 'salt',
  });
  const displaySets = [...files].filter(([path]) => path.endsWith('/metadata.json'));

  it('FED-U-1: splits the series into display sets, each with its own document', () => {
    const view = files.get('content/7/views/default/index.json');
    expect(view.map(d => [d.rule, d.NumberOfFrames])).toEqual([
      ['localizer', 2],
      ['volume3d', 4],
      [expect.any(String), 3],
    ]);
    expect(displaySets).toHaveLength(3);
  });

  it('FED-U-1: two studies with the same structure get different display-set UIDs', () => {
    const uidsOf = (instances, options) =>
      [...federateStudy(instances, options).files]
        .find(([path]) => path.endsWith('/views/default/index.json'))[1]
        .map(d => d.DisplaySetUID);
    const other = study().map(i => ({ ...i, StudyInstanceUID: '1.2.840.99.3' }));
    const all = [
      ...uidsOf(study(), { root: ROOT, study: 7 }),
      ...uidsOf(study(), { root: ROOT, study: 8 }),
      ...uidsOf(study(), { uids: 'original' }),
      ...uidsOf(other, { uids: 'original' }),
    ];
    expect(new Set(all).size).toBe(12);
  });

  it('FED-U-4: the content holds no identity and no original UID', () => {
    const content = documentsUnder(files, 'content/').join('\n');
    for (const secret of [
      STUDY,
      CT,
      ENHANCED,
      OUTSIDE,
      'Doe^Jane',
      'MRN-12345',
      'General Hospital',
      'A123',
      '20261103',
    ]) {
      expect(content).not.toContain(secret);
    }
    expect(content).toContain(`${ROOT}.7.1.1`);
  });

  it('FED-U-3: a frame of the content and the instance map gives the original attributes', () => {
    const view = files.get('content/7/views/default/index.json');
    for (const { DisplaySetUID } of view) {
      const displaySet = files.get(`content/7/displaysets/${DisplaySetUID}/metadata.json`);
      const instanceMap = files.get(
        `identity/original/studies/${STUDY}/instances/${DisplaySetUID}.json`
      );
      const frame = frameAt(1, displaySet, instanceMap);
      const source = study().find(i => i.SOPInstanceUID === frame.SOPInstanceUID);
      expect(frame.SeriesInstanceUID).toBe(source.SeriesInstanceUID);
      expect(frame.Rows).toBe(source.Rows);
      if (source.ImagePositionPatient)
        expect(frame.ImagePositionPatient).toEqual(source.ImagePositionPatient);
      else expect(frame.ImagePositionPatient).toEqual([-128, -128, -2]);
    }
  });

  it('FED-U-3: a lazy frame of frameReader reads like frameAt, and a set value stays on its frame', () => {
    const view = files.get('content/7/views/default/index.json');
    for (const { DisplaySetUID } of view) {
      const documents = [
        files.get(`content/7/displaysets/${DisplaySetUID}/metadata.json`),
        files.get(`identity/original/studies/${STUDY}/instances/${DisplaySetUID}.json`),
        files.get(`identity/original/studies/${STUDY}/index.json`),
      ];
      const reader = frameReader(...documents);
      for (let i = 0; i < reader.length; i++) {
        const frame = reader.frame(i);
        const flat = {};
        for (const key in frame) flat[key] = frame[key];
        expect(flat).toEqual(frameAt(i, ...documents));
        expect(JSON.parse(JSON.stringify(frame))).toEqual(JSON.parse(JSON.stringify(flat)));
      }
      const frame = reader.frame(0);
      frame.WindowCenter = 40;
      expect([frame.WindowCenter, 'WindowCenter' in frame]).toEqual([40, true]);
      expect(reader.frame(0).WindowCenter).toBeUndefined();
      delete frame.Rows;
      expect('Rows' in frame).toBe(false);
    }
  });

  it('FED-U-6: references inside the study use content UIDs; other references stay in the instance map', () => {
    const axial = displaySets.map(([, d]) => d).find(d => d._meta.rule === 'volume3d');
    expect(valueAt(axial.GeneralImage.ReferencedImageSequence, 2)[0].ReferencedSOPInstanceUID).toBe(
      `${ROOT}.7.1.1`
    );
    expect(valueAt(axial.Unassigned.ReferencedSeriesSequence, 2)[0].SeriesInstanceUID).toBe(
      `${ROOT}.7.1`
    );
    const instanceMap = files.get(
      `identity/original/studies/${STUDY}/instances/${axial._meta.displaySetUID}.json`
    );
    expect(
      valueAt(instanceMap.GeneralImage.SourceImageSequence, 2)[0].ReferencedSOPInstanceUID
    ).toBe(OUTSIDE);
  });

  it('FED-U-7: writes a patient document and a FHIR Patient resource with no plain patient ID in the key', () => {
    expect(patientKey).not.toContain('MRN');
    const studyDir = `identity/original/studies/${STUDY}/`;
    const link = files.get(`${studyDir}index.json`)._links.patient;
    expect(new URL(link, `file:///${studyDir}`).pathname.slice(1)).toBe(
      `identity/original/patients/${patientKey}/index.json`
    );
    const fhir = files.get(`identity/original/patients/${patientKey}/patient.fhir.json`);
    expect(fhir).toMatchObject({
      resourceType: 'Patient',
      id: patientKey,
      identifier: [{ value: 'MRN-12345', assigner: { display: 'HOSPITAL-A' } }],
      name: [{ family: 'Doe', given: ['Jane'] }],
      gender: 'female',
      birthDate: '1970-04-12',
    });
    expect(files.get(`identity/original/studies/${STUDY}/patient-study.json`)).toMatchObject({
      PatientStudy: { PatientAge: '056Y' },
    });
  });

  it('FED-U-3: a study or patient value that differs in one instance comes back for that frame', () => {
    const instances = study();
    instances[3].StudyTime = '101200.00';
    delete instances[3].PatientBirthDate;
    const result = federateStudy(instances, { uids: 'original', patientSalt: 'salt' });
    const id = `identity/original/studies/${STUDY}`;
    const axial = result.files
      .get(`content/${STUDY}/views/default/index.json`)
      .find(d => d.rule === 'volume3d');
    const frameOf = i =>
      frameAt(
        i,
        result.files.get(`content/${STUDY}/displaysets/${axial.DisplaySetUID}/metadata.json`),
        result.files.get(`${id}/instances/${axial.DisplaySetUID}.json`),
        result.files.get(`${id}/index.json`),
        result.files.get(`identity/original/patients/${result.patientKey}/index.json`)
      );
    // instances[3] is the second axial frame.
    expect([frameOf(0).StudyTime, frameOf(1).StudyTime]).toEqual(['101200', '101200.00']);
    expect([frameOf(0).PatientBirthDate, frameOf(1).PatientBirthDate ?? null]).toEqual([
      '19700412',
      null,
    ]);
  });

  it('FED-U-10: the reader rejects a format version that it does not know', () => {
    const doc = files.get(`identity/original/studies/${STUDY}/index.json`);
    expect(() => frameAt(0, { ...doc, _meta: { ...doc._meta, version: '9.0' } })).toThrow(
      /version 9\.0/
    );
  });

  it('FED-U-16: in memory, the documents can keep the original UIDs', () => {
    const result = federateStudy(study(), { uids: 'original' });
    const view = result.files.get(`content/${STUDY}/views/default/index.json`);
    const axial = view.find(d => d.rule === 'volume3d');
    const displaySet = result.files.get(
      `content/${STUDY}/displaysets/${axial.DisplaySetUID}/metadata.json`
    );
    const refs = valueAt(displaySet.GeneralImage.ReferencedImageSequence, 2);
    expect(refs[0].ReferencedSOPInstanceUID).toBe(`${CT}.1`);
    expect(
      valueAt(displaySet.GeneralImage.SourceImageSequence, 2)[0].ReferencedSOPInstanceUID
    ).toBe(OUTSIDE);
    expect([...result.files.keys()].some(path => path.startsWith('local/'))).toBe(false);
  });

  it('FED-U-18: the series query links all files, and each frame equals the split layout', () => {
    const options = { uids: 'original', patientSalt: 'salt' };
    const split = federateStudy(study(), options).files;
    const single = federateStudy(study(), { ...options, layout: 'single' }).files;
    const root = `studies/${STUDY}/federated`;
    const query = single.get(`${root}/series.json`);
    const resolveLink = href => new URL(href, `file:///${root}/`).pathname.slice(1);
    const studyDoc = single.get(resolveLink(query._links.study));
    const patient = single.get(resolveLink(query._links.patient));
    const id = `identity/original/studies/${STUDY}`;
    const hrefs = query.series.flatMap(s => s.displaySets.map(d => [s, d]));
    expect(hrefs).toHaveLength(3);
    for (const [series, d] of hrefs) {
      const reader = frameReader(
        single.get(resolveLink(d.href)),
        series.document,
        studyDoc,
        patient
      );
      const seriesIndex = split.get(`${id}/series/index.json`);
      const expected = frameReader(
        split.get(`content/${STUDY}/displaysets/${d.DisplaySetUID}/metadata.json`),
        split.get(`${id}/instances/${d.DisplaySetUID}.json`),
        split.get(`${id}/series/${seriesIndex.find(s => s.series === series.series).identity}`),
        split.get(`${id}/index.json`),
        split.get(`${id}/patient-study.json`),
        split.get([...split.keys()].find(p => /patients\/[^/]+\/index\.json$/.test(p)))
      );
      for (let i = 0; i < reader.length; i++)
        expect({ ...reader.frame(i) }).toEqual({ ...expected.frame(i) });
    }
    expect(() => federateStudy(study(), { root: ROOT, study: 7, layout: 'single' })).toThrow();
  });

  it('FED-U-7: with no patient documents, the study document holds the patient attributes', () => {
    const patientOf = frame => [frame.PatientName?.[0]?.Alphabetic, frame.PatientID];
    const expected = ['Doe^Jane', 'MRN-12345'];
    const id = `identity/original/studies/${STUDY}`;
    const split = federateStudy(study(), { uids: 'original' }).files;
    expect([...split.keys()].some(p => p.includes('/patients/'))).toBe(false);
    for (const { DisplaySetUID, series } of split.get(
      `content/${STUDY}/views/default/index.json`
    )) {
      const seriesIndex = split.get(`${id}/series/index.json`);
      const reader = frameReader(
        split.get(`content/${STUDY}/displaysets/${DisplaySetUID}/metadata.json`),
        split.get(`${id}/instances/${DisplaySetUID}.json`),
        split.get(`${id}/series/${seriesIndex.find(s => s.series === series).identity}`),
        split.get(`${id}/index.json`),
        split.get(`${id}/patient-study.json`)
      );
      expect(patientOf(reader.frame(0))).toEqual(expected);
    }
    const root = `studies/${STUDY}/federated`;
    const single = federateStudy(study(), { uids: 'original', layout: 'single' }).files;
    const query = single.get(`${root}/series.json`);
    expect(query._links.patient).toBeUndefined();
    for (const s of query.series) {
      for (const d of s.displaySets) {
        const reader = frameReader(
          single.get(`${root}/${d.href}`),
          s.document,
          single.get(`${root}/study.json`)
        );
        expect(patientOf(reader.frame(0))).toEqual(expected);
      }
    }
  });

  it('FED-U-8: a new instance keeps the numbers of the earlier instances', () => {
    const first = federateStudy(study(), { root: ROOT, study: 7 });
    const more = [...study(), ctInstance(0, 'AXIAL', 2.5)];
    const second = federateStudy(more, { root: ROOT, study: 7, uidIndex: first.uidIndex });
    const ct = second.uidIndex.series.find(s => s.SeriesInstanceUID === CT);
    expect(ct.series).toBe(1);
    expect(valueAt(ct.SOPInstanceUID, 0)).toBe(`${CT}.1`);
    expect(valueAt(ct.SOPInstanceUID, ct.count - 1)).toBe(`${CT}.0`);
  });
});
