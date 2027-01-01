/**
 * Shared client formatting and clamping helpers for Svelte UI components.
 */

export function clampPercent(value: unknown, options?: { round?: boolean }): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const clamped = Math.max(0, Math.min(100, numeric));
  return options?.round ? Math.round(clamped) : clamped;
}

export function formatBytes(
  value: unknown,
  style: 'compact' | 'fixed' | 'iec' = 'compact',
): string {
  const safe = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

  if (style === 'iec') {
    if (safe < 1024) return `${Math.round(safe)} B`;
    if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KiB`;
    return `${(safe / (1024 * 1024)).toFixed(2)} MiB`;
  }

  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  if (style === 'fixed') {
    let scaled = safe;
    let unitIndex = 0;
    while (scaled >= 1024 && unitIndex < units.length - 1) {
      scaled /= 1024;
      unitIndex++;
    }
    return `${scaled.toFixed(1)} ${units[unitIndex]}`;
  }

  if (safe === 0) return '0 B';
  const i = Math.min(units.length - 1, Math.floor(Math.log(safe) / Math.log(1024)));
  return `${Math.round((safe / Math.pow(1024, i)) * 100) / 100} ${units[i]}`;
}

export function formatDate(
  value: string | undefined | null,
  style: 'locale' | 'relative' | 'short-us' = 'locale',
): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  if (style === 'relative') {
    const diffMins = Math.floor((Date.now() - date.getTime()) / 60000);
    if (diffMins < 1) return 'just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    return diffHours < 24 ? `${diffHours}h ago` : date.toLocaleDateString();
  }

  if (style === 'short-us') {
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  return date.toLocaleString();
}
