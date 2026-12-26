// Turns TIDAL's answer for one track into the few facts Jam needs.

// "PT4M5S" → milliseconds
export function isoMs(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(iso || '');
  if (!m) return 0;
  const [d, h, mi, s] = m.slice(1).map((x) => Number(x || 0));
  return Math.round((((d * 24 + h) * 60 + mi) * 60 + s) * 1000);
}

export function toSong(doc) {
  const a = doc?.data?.attributes;
  if (!a?.title) return null;
  const linked = (rel) => (doc.data.relationships?.[rel]?.data || [])
    .map((x) => (doc.included || []).find((i) => i.type === x.type && i.id === x.id)?.attributes)
    .filter(Boolean);
  return {
    title: a.title,
    version: a.version || '',
    artists: linked('artists').map((x) => x.name).filter(Boolean),
    album: linked('albums')[0]?.title || '',
    durationMs: isoMs(a.duration),
    isrc: a.isrc || '',
  };
}
