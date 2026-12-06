// Copies the developer docs (ts-sdks/docs/src/content/docs, the pages docs.octap.biz is built from)
// into dist/docs-content, so the published package and the image serve the same pages to the model
// (OCT-433, src/docs.ts). Only Markdown is copied.
import { cpSync, existsSync, rmSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';

const from = new URL('../../../docs/src/content/docs/', import.meta.url);
const to = new URL('../dist/docs-content/', import.meta.url);
if (!existsSync(from)) throw new Error(`The docs pages are missing: ${fileURLToPath(from)}`);
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true, filter: (path) => !/\.[^/\\]+$/.test(path) || /\.mdx?$/.test(path) });
