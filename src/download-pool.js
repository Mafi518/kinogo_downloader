export async function runDownloadPool(items, {
  concurrency,
  resolve,
  download,
  onState,
  continueOnError = true,
}) {
  const active = new Set();
  const results = [];

  for (const item of items) {
    while (active.size >= concurrency) await Promise.race(active);
    onState?.(item, 'resolving');
    let media;
    try {
      media = await resolve(item);
    } catch (error) {
      const result = { item, status: 'failed', phase: 'resolve', error };
      results.push(result);
      onState?.(item, 'failed', result);
      if (!continueOnError) throw error;
      continue;
    }

    const promise = (async () => {
      onState?.(item, 'downloading', { media });
      try {
        const value = await download(item, media);
        const result = { item, status: 'completed', value };
        results.push(result);
        onState?.(item, 'completed', result);
      } catch (error) {
        const result = { item, status: 'failed', phase: 'download', error };
        results.push(result);
        onState?.(item, 'failed', result);
        if (!continueOnError) throw error;
      }
    })().finally(() => active.delete(promise));
    active.add(promise);
  }
  await Promise.all(active);
  return results;
}
