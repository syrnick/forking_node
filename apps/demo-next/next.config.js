// Next preloads every page entry in the background after start
// (experimental.preloadEntriesOnStart, on by default), without awaiting it.
// The demo turns that off so the variants control when bundles load:
// DEMO_NEXT_PRELOAD=1 restores Next's default.
module.exports = {
  poweredByHeader: false,
  experimental: { preloadEntriesOnStart: process.env.DEMO_NEXT_PRELOAD === '1' },
};
