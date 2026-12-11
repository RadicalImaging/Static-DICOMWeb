import fs from 'fs';

/**
 * Puts `stagingDir` in place of `targetDir` with two renames. When the second rename fails (on
 * Windows, for example, while a process holds a file of the target open), the old directory goes
 * back in place, so the target is never absent after a failure. A crash between the two renames
 * leaves the target absent; recoverReplaceDirectory repairs that on the next run.
 * @param {string} stagingDir - The new content
 * @param {string} targetDir - The directory to replace
 * @param {string} [retiredDir] - Where the old content waits during the swap
 */
export async function replaceDirectory(stagingDir, targetDir, retiredDir = `${targetDir}.old`) {
  await fs.promises.rm(retiredDir, { recursive: true, force: true });
  if (fs.existsSync(targetDir)) {
    await fs.promises.rename(targetDir, retiredDir);
  }
  try {
    await fs.promises.rename(stagingDir, targetDir);
  } catch (error) {
    if (fs.existsSync(retiredDir) && !fs.existsSync(targetDir)) {
      await fs.promises.rename(retiredDir, targetDir);
    }
    throw error;
  }
  await fs.promises.rm(retiredDir, { recursive: true, force: true });
}

/**
 * Finishes or undoes a replaceDirectory swap that a crash interrupted. A missing `targetDir`
 * next to `stagingDir` or `retiredDir` means that a swap was in progress:
 * - when `isComplete(stagingDir)` is true, the staging directory becomes the target;
 * - otherwise the staging directory goes, and the retired directory, if any, goes back.
 * When the target exists, a leftover retired directory is only waste, so it goes too.
 * Call it before anything reads the target.
 * @param {string} stagingDir - The new content
 * @param {string} targetDir - The directory that replaceDirectory replaces
 * @param {string} retiredDir - Where the old content waits during the swap
 * @param {(stagingDir: string) => Promise<boolean>} isComplete - True when the staging is whole
 * @returns {Promise<string|undefined>} - 'completed', 'rolled back' or 'removed', when it acted
 */
export async function recoverReplaceDirectory(stagingDir, targetDir, retiredDir, isComplete) {
  if (fs.existsSync(targetDir)) {
    await fs.promises.rm(retiredDir, { recursive: true, force: true });
    return undefined;
  }
  const staged = fs.existsSync(stagingDir);
  if (staged && (await isComplete(stagingDir))) {
    await fs.promises.rename(stagingDir, targetDir);
    await fs.promises.rm(retiredDir, { recursive: true, force: true });
    return 'completed';
  }
  await fs.promises.rm(stagingDir, { recursive: true, force: true });
  if (fs.existsSync(retiredDir)) {
    await fs.promises.rename(retiredDir, targetDir);
    return 'rolled back';
  }
  return staged ? 'removed' : undefined;
}
