/** The CSS with every `@layer name { ... }` block cut out, so what is left is outside every layer. */
export function outsideLayers(src: string): string {
  let out = '', i = 0;
  while (i < src.length) {
    const at = src.slice(i).search(/@layer\s+\w+\s*\{/) < 0 ? -1 : i + src.slice(i).search(/@layer\s+\w+\s*\{/);
    if (at < 0) { out += src.slice(i); break; }
    out += src.slice(i, at);
    const open = src.indexOf('{', at);
    let depth = 1, j = open + 1;
    while (depth > 0 && j < src.length) { if (src[j] === '{') depth++; else if (src[j] === '}') depth--; j++; }
    i = j;
  }
  return out;
}
