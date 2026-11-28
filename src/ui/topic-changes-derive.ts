// Match in reading order without quadratic work on large topics. Keep the common edges
// even when the remaining middle is too large to align.
export function orderedMatches<T>(
  before: readonly T[],
  after: readonly T[],
  score: (a: T, b: T) => number,
  limit: number,
  same: (a: T, b: T) => boolean = (a, b) => score(a, b) > 0,
): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  let start = 0;
  let endA = before.length;
  let endB = after.length;
  while (start < endA && start < endB && same(before[start]!, after[start]!)) {
    matches.push([start, start]);
    start++;
  }
  while (start < endA && start < endB && same(before[endA - 1]!, after[endB - 1]!)) {
    endA--;
    endB--;
  }
  if (start < endA && start < endB && (endA - start) * (endB - start) <= limit) {
    const stride = endB - start + 1;
    const values = new Uint32Array((endA - start + 1) * stride);
    const pairs = new Uint32Array(values.length);
    for (let a = endA - 1; a >= start; a--) {
      for (let b = endB - 1; b >= start; b--) {
        const at = (a - start) * stride + b - start;
        const weight = score(before[a]!, after[b]!);
        pairs[at] = weight;
        values[at] = Math.max(
          values[at + stride]!,
          values[at + 1]!,
          weight ? weight + values[at + stride + 1]! : 0,
        );
      }
    }
    let a = start;
    let b = start;
    while (a < endA && b < endB) {
      const at = (a - start) * stride + b - start;
      const weight = pairs[at]!;
      if (weight && values[at] === weight + values[at + stride + 1]!) {
        matches.push([a++, b++]);
      } else if (values[at] === values[at + stride]) a++;
      else b++;
    }
  }
  for (let a = endA, b = endB; a < before.length; a++, b++) matches.push([a, b]);
  return matches;
}

// Visit unmatched intervals between ordered pairs, including either edge.
export function matchGaps(
  matches: ReadonlyArray<readonly [number, number]>,
  before: number,
  after: number,
  visit: (a: number, endA: number, b: number, endB: number) => void,
) {
  let a = 0;
  let b = 0;
  for (const [nextA, nextB] of matches) {
    if (a !== nextA || b !== nextB) visit(a, nextA, b, nextB);
    a = nextA + 1;
    b = nextB + 1;
  }
  if (a !== before || b !== after) visit(a, before, b, after);
}
