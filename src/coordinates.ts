export type Position = { line: number; character: number };

export function linesOf(text: string): string[] {
  // Split on LF, removing CR only where it participates in CRLF.
  return text.split(/\r?\n/);
}

export function toLsp(text: string, line: number, character: number): Position {
  const source = linesOf(text)[line - 1];
  if (!Number.isSafeInteger(line) || line < 1 || source === undefined) throw new Error('Line is out of range.');
  const points = Array.from(source);
  if (!Number.isSafeInteger(character) || character < 1 || character > points.length + 1) throw new Error('Character is out of range.');
  return { line: line - 1, character: points.slice(0, character - 1).join('').length };
}

export function fromLsp(text: string, position: Position): Position & { source: string } {
  const source = linesOf(text)[position.line];
  if (!Number.isSafeInteger(position.line) || position.line < 0 || source === undefined) throw new Error('Server line is out of range.');
  if (!Number.isSafeInteger(position.character) || position.character < 0 || position.character > source.length) throw new Error('Server character is out of range.');
  // If a server points into a surrogate pair, report the whole code point.
  return { line: position.line + 1, character: Array.from(source.slice(0, position.character)).length + 1
    - Number(position.character > 0 && /[\uDC00-\uDFFF]/.test(source[position.character] ?? '') && /[\uD800-\uDBFF]/.test(source[position.character - 1])), source };
}

export function endOf(text: string): Position {
  const lines = linesOf(text);
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
}
