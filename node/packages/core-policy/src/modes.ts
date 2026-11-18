export const MODE_RANK: Record<string, number> = {
  full: 0,
  auto: 1,
  always_ask: 2,
  unattended: 3,
}

export function stricterMode(first: string, second: string): string {
  return (MODE_RANK[first] ?? 1) >= (MODE_RANK[second] ?? 1) ? first : second
}
