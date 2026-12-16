// One-based UTF-16 line/column for offsets, breaking lines at \r\n, \n and \r.
export function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\r') { if (text[i + 1] === '\n') i += 1; starts.push(i + 1); }
    else if (c === '\n') starts.push(i + 1);
  }
  return offset => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}
