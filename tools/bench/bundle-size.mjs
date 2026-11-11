import { readFileSync, statSync } from 'node:fs';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import { basename } from 'node:path';

const files = process.argv.slice(2);
for (const file of files) {
  const buf = readFileSync(file);
  const gzip = gzipSync(buf, { level: 9 });
  const br = brotliCompressSync(buf, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
  console.log(JSON.stringify({
    file: basename(file),
    raw: statSync(file).size,
    gzip: gzip.length,
    brotli: br.length,
  }));
}
