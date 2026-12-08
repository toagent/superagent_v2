const frontendExtension = /\.(?:tsx|jsx|vue|svelte|html|css|scss|less)$/i;
const frontendDirectory = /(?:^|\/)(?:web|ui|frontend|client|pages|components|views)(?:\/|$)/i;
const documentation = /\.(?:md|mdx|markdown|rst|adoc|txt|pdf)$/i;

export function selectPrinciples(raw: string, scopeWrite?: readonly string[]): string {
  if (!scopeWrite?.length || scopeWrite.some(path => /^(?:\.\/)?\*\*\/\*$/.test(path))) return raw;

  const domains = new Set<string>();
  for (const entry of scopeWrite) {
    const path = entry.replace(/:\d+-\d+$/, '').replaceAll('\\', '/');
    if (documentation.test(path) || /(?:^|\/)(?:readme|changelog|license|notice)$/i.test(path))
      continue;
    if (frontendExtension.test(path) || frontendDirectory.test(path)) domains.add('FE');
    else if (!/(?:^|\/)docs?(?:\/|$)/i.test(path) || /\.[a-z\d]+$/i.test(path)) domains.add('BE');
  }
  const [core, ...sections] = raw.split(/^(?=### \[(?:FE|BE)\] )/m);
  return core + sections.filter(section => domains.has(section.slice(5, 7))).join('');
}
