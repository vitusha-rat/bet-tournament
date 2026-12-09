import Big from 'big.js';

/** Net win converted to USD and rounded down to whole points; never negative. */
export function calculatePoints(stake: string, winAmount: string, rateToUsd: string): number {
  const net = new Big(winAmount).minus(stake);
  if (net.lte(0)) return 0;
  const points = net.times(rateToUsd).round(0, Big.roundDown);
  return Number(points.toString());
}
