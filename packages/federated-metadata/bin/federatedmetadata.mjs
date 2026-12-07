#!/usr/bin/env node
import fs from 'node:fs';
import { Command } from 'commander';
import { createMain } from '../lib/createMain.mjs';

const program = new Command();
program
  .name('federatedmetadata')
  .description('Preliminary federated display-set metadata (format 0.1), from a DICOMweb tree');

program
  .command('create')
  .description('Write the federated metadata documents of studies into a separate output root')
  .argument('[studyUIDs...]', 'the studies; all the studies of the tree when none is given')
  .requiredOption('--dicomdir <path>', 'the DICOMweb tree that create-dicomweb wrote')
  .requiredOption('--output <path>', 'the root of the federated files')
  .option('--split-rules <file>', 'a JSON split rule set of @cornerstonejs/metadata')
  .option('--no-patient', 'do not write the patient documents')
  .option(
    '--layout <layout>',
    'split (content and identity tiers) or single (original UIDs; serve with the DICOMweb access)',
    'split'
  )
  .action((studyUIDs, opts) => {
    const splitRules = opts.splitRules
      ? JSON.parse(fs.readFileSync(opts.splitRules, 'utf8'))
      : undefined;
    const written = createMain(studyUIDs, { ...opts, splitRules });
    for (const { studyUID, study, files } of written) {
      console.log(`study ${study}: ${files} documents for ${studyUID}`);
    }
  });

program.parse();
