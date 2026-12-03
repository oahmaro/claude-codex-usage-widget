// Month buckets are local-time, matching how a person reads "this month" on the
// widget rather than how timestamps are stored.
export function monthKey(epochSec) {
  const date = new Date(epochSec * 1000);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${date.getFullYear()}-${month}`;
}

export function dayKey(epochSec) {
  const date = new Date(epochSec * 1000);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
