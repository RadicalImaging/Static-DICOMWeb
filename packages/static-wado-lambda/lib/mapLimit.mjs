/**
 * Maps `items` with the async `fn`, with at most `limit` calls in parallel. The results keep the
 * order of the items. The first rejection rejects the whole map.
 * @param {Array} items
 * @param {number} limit
 * @param {(item: *, index: number) => Promise<*>} fn
 * @returns {Promise<Array>}
 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export default mapLimit;
