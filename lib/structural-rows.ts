/**
 * Append-only structural sharing for flat row snapshots.
 *
 * nsh's host decoder requires a real JS Array, but indexed reads follow the
 * prototype chain. The stable prefix therefore lives in one append-only base
 * array; each published frame is a fresh, hollow Array whose tail owns only
 * the rows after that prefix. Freezing is unnecessary because the base is
 * private and existing indexes are never mutated—when a boundary moves
 * backwards the base is rebuilt instead. Prior frames keep fresh array objects
 * and their own tail slots, preserving immutable snapshot semantics while a
 * settled thousand-row prefix is not copied for every streaming delta.
 */
export function structuralRowMaterializer<T>(): (prefixLength: number, previous: readonly T[], totalLength: number, readPrevious?: (index: number) => T) => T[] {
  let base: T[] = [];
  let baseLength = 0;
  return (prefixLength, previous, totalLength, readPrevious) => {
    if (prefixLength < baseLength) {
      base = readPrevious ? Array.from({ length: prefixLength }, (_, at) => readPrevious(at)) : previous.slice(0, prefixLength);
      baseLength = prefixLength;
    } else if (prefixLength > baseLength) {
      for (let at = baseLength; at < prefixLength; at++) base.push(readPrevious ? readPrevious(at) : previous[at]);
      baseLength = prefixLength;
    }
    const out: T[] = [];
    Object.setPrototypeOf(out, base);
    out.length = totalLength;
    return out;
  };
}
