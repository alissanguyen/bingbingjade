/**
 * Split an amount (e.g. a promotional discount) across line amounts in
 * proportion to their size, in whole cents, using the largest-remainder
 * method so the parts always sum exactly to the total. Returns the reduced
 * line amounts (never below zero).
 */
export function allocateProportionally(lineCents: number[], amountCents: number): number[] {
  const total = lineCents.reduce((s, c) => s + Math.max(0, c), 0);
  if (amountCents <= 0 || total <= 0) return [...lineCents];
  const take = Math.min(amountCents, total);
  const raw = lineCents.map((c) => (Math.max(0, c) * take) / total);
  const shares = raw.map(Math.floor);
  let rest = take - shares.reduce((s, c) => s + c, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (rest <= 0) break;
    shares[i] += 1;
    rest -= 1;
  }
  return lineCents.map((c, i) => Math.max(0, c - shares[i]));
}
