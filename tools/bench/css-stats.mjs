import { readFileSync } from 'node:fs';

const css = readFileSync(process.argv[2] ?? 'packages/frontend/src/index.css', 'utf8');
const count = (pattern) => (css.match(pattern) ?? []).length;
const selectors = [...css.matchAll(/(^|})\s*([^@{}][^{}]*)\{/g)].map((match) => match[2].trim());
const classNames = new Set();
for (const selector of selectors) {
  for (const match of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) classNames.add(match[1]);
}
console.log(JSON.stringify({
  bytes: css.length,
  lines: css.split('\n').length,
  rulesApprox: count(/\{/g),
  mediaQueries: count(/@media/g),
  keyframes: count(/@keyframes/g),
  boxShadow: count(/box-shadow/g),
  gradients: count(/gradient\(/g),
  backdropFilter: count(/backdrop-filter/g),
  filter: count(/(?<!backdrop-)filter:/g),
  transition: count(/transition:/g),
  animation: count(/animation:/g),
  willChange: count(/will-change/g),
  contentVisibility: count(/content-visibility/g),
  contain: count(/\bcontain:/g),
  positionSticky: count(/position:\s*sticky/g),
  important: count(/!important/g),
  uniqueClasses: classNames.size,
}, null, 2));
