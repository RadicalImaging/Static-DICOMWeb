import fs from 'fs';
import os from 'os';
import path from 'path';
import { replaceDirectory } from '../lib/alternates/replaceDirectory.mjs';

/**
 * The user experience must have this (VOL-I-9): a failed swap keeps the old store, so the
 * volume URI of the instances never points to a missing file after the command stops.
 */
describe('replaceDirectory', () => {
  let dir, staging, target;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replace-dir-'));
    staging = path.join(dir, 'volumes.tmp');
    target = path.join(dir, 'volumes');
    fs.mkdirSync(staging);
    fs.writeFileSync(path.join(staging, 'zarr.json'), 'new');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'zarr.json'), 'old');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('puts the new directory in place', async () => {
    await replaceDirectory(staging, target);
    expect(fs.readFileSync(path.join(target, 'zarr.json'), 'utf8')).toBe('new');
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(`${target}.old`)).toBe(false);
  });

  it('puts the old directory back when the second rename fails', async () => {
    const rename = fs.promises.rename;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === staging) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return rename(from, to);
    });
    await expect(replaceDirectory(staging, target)).rejects.toMatchObject({ code: 'EPERM' });
    expect(fs.readFileSync(path.join(target, 'zarr.json'), 'utf8')).toBe('old');
  });
});
