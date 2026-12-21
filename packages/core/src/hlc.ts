/**
 * Generates or advances a Hybrid Logical Clock (HLC) string (`<wallTimeMs>-<counter>-<deviceId>`)
 * for deterministic conflict-free sync across Phone, Web, and Personal PC.
 */
export function advanceHlcTimestamp(
  deviceId: string,
  previousHlc?: string,
  now = Date.now()
): string {
  const paddedNow = String(now).padStart(15, '0');
  if (!previousHlc) {
    return `${paddedNow}-0000-${deviceId}`;
  }
  const parts = previousHlc.split('-');
  const prevTime = parts[0] ?? '';
  const prevCounter = parseInt(parts[1] ?? '0', 10) || 0;

  if (paddedNow > prevTime) {
    return `${paddedNow}-0000-${deviceId}`;
  }
  const nextCounter = String(prevCounter + 1).padStart(4, '0');
  return `${prevTime}-${nextCounter}-${deviceId}`;
}
