// The data cache shared by every route. It lives on globalThis.__demo, which
// the custom server (app.js) creates and fills during warm-up, so it is the
// same object in Next's server bundles and in the server. Keys missing from
// the cache are fetched from the upstream service on demand.
export async function getItems(page) {
  const d = globalThis.__demo;
  const keys = d.keysFor(page);
  const items = [];
  for (const k of keys) items.push(d.cache.get(k) ?? (await d.fetchKey(k)));
  return items;
}
