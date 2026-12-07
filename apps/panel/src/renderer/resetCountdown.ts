/**
 * Cuánto falta para que se renueve una ventana de uso Claude, en corto para
 * el footer (72 px): «45m», «2h10», «3d4h». '' si no consta o ya pasó.
 */
export function formatResetIn(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.ceil((t - now) / 60_000);
  if (min <= 0) return '';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h${String(min % 60).padStart(2, '0')}`;
  const d = Math.floor(h / 24);
  const hRest = h % 24;
  return hRest ? `${d}d${hRest}h` : `${d}d`;
}

/** Tooltip: hora local exacta de renovación. */
export function resetTooltip(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return `Se renueva ${new Date(t).toLocaleString('es-ES', {
    weekday: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}
