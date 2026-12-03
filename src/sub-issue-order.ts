/**
 * Orders issue numbers by their place in `order`, a container's sub-issues in GitHub's sub-issue
 * order; any not in it go last, by number. Shared by the board read and the page, so it imports nothing.
 */
export function bySubIssueOrder(order: readonly number[]): (left: number, right: number) => number {
  const position = new Map(order.map((number, index) => [number, index]));
  return (left, right) => {
    const a = position.get(left) ?? Number.POSITIVE_INFINITY;
    const b = position.get(right) ?? Number.POSITIVE_INFINITY;
    return a === b ? left - right : a - b;
  };
}
