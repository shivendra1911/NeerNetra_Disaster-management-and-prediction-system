export function friendlyName(raw?: string | null, fallback = 'Nearby phone'): string {
  if (!raw) return fallback;
  let s = String(raw).trim();
  if (!s) return fallback;

  // Strip wrapper like "Citizen [Vivo V2437]" -> "Vivo V2437"
  const bracket = s.match(/^citizen\s*\[\s*([^\]]+)\s*\]$/i);
  if (bracket && bracket[1]) {
    s = bracket[1].trim();
  }
  s = s.replace(/^citizen\s*\[/i, '').replace(/\]$/, '').trim();

  // Hide raw device IDs / MAC addresses from normal user UI
  if (
    /^dev_[0-9a-f]{4,}$/i.test(s) ||
    /^node_[0-9a-f]{4,}$/i.test(s) ||
    /^local_device$/i.test(s) ||
    /^remote_node$/i.test(s) ||
    /^([0-9a-f]{2}[:\-]){5}[0-9a-f]{2}$/i.test(s) ||
    /^[0-9a-f]{8,}$/i.test(s)
  ) {
    return fallback;
  }

  // Shorten verbose brand prefixes
  s = s
    .replace(/^motorola\s+moto\s+/i, 'Moto ')
    .replace(/^samsung\s+galaxy\s+/i, 'Galaxy ')
    .replace(/^xiaomi\s+redmi\s+/i, 'Redmi ')
    .replace(/\s*\(group call\)\s*/i, '')
    .trim();

  if (s.length > 26) {
    s = s.slice(0, 25).trim() + '…';
  }
  return s || fallback;
}

export function formatRelativeTime(tsMs?: number | null, nowMs: number = Date.now()): string {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return 'Unknown';
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 45) return 'Just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function formatDistance(meters?: number | null): string {
  if (meters == null || !Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `${Math.round(meters / 10) * 10 || Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export function formatDurationMin(minutes?: number | null): string {
  if (minutes == null || !Number.isFinite(minutes) || minutes <= 0) return '';
  const m = Math.max(1, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}
