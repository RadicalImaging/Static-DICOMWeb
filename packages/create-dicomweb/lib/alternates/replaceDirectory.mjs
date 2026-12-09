import fs from 'fs';

/**
 * Puts `stagingDir` in place of `targetDir` with two renames. When the second rename fails (on
 * Windows, for example, while a process holds a file of the target open), the old directory goes
 * back in place, so the target is never absent after a failure.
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
