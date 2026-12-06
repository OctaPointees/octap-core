import type { McpServer } from '@modelcontextprotocol/server';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import { result, runToolCall } from './tool-kit.js';

/**
 * The developer docs (docs.octap.biz) for the model (OCT-433): the same Markdown pages the site is
 * built from, `ts-sdks/docs/src/content/docs`, so the two never disagree. The build copies them next
 * to this module (`dist/docs-content`, see `scripts/copy-docs.mjs`) for the published package and the
 * image; from source, they are read where the site keeps them. Nothing here calls Core.
 */
export const DOCS_SITE = 'https://docs.octap.biz';

export type DocLocale = 'en' | 'vi';
export const DOC_LOCALES: readonly DocLocale[] = ['en', 'vi'];

export interface DocPage {
  /** The page's path on the site, without the locale: `guides/receive-webhooks`, or `` for the home page. */
  path: string;
  locale: DocLocale;
  title: string;
  description: string;
  /** The page as Markdown, without its front matter. */
  content: string;
  url: string;
}

const CANDIDATE_ROOTS = [
  new URL('./docs-content/', import.meta.url), // built: dist/docs-content
  new URL('../../../docs/src/content/docs/', import.meta.url), // source: ts-sdks/docs
];

/** Where the pages are, or `null` when neither copy is there (a broken build). */
export function docsRoot(): string | null {
  for (const url of CANDIDATE_ROOTS) {
    const path = fileURLToPath(url);
    if (existsSync(path)) return path;
  }
  return null;
}

/** The page's URL on the site: `https://docs.octap.biz/vi/guides/receive-webhooks/`. */
export function docUrl(path: string, locale: DocLocale): string {
  const prefix = locale === 'vi' ? 'vi/' : '';
  return `${DOCS_SITE}/${prefix}${path ? `${path}/` : ''}`;
}

function frontMatter(source: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { fields: {}, body: source };
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]] = field[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { fields, body: source.slice(match[0].length) };
}

/** Every page under `root`, English and Vietnamese, sorted by locale then path. */
export function readDocs(root: string): DocPage[] {
  const pages: DocPage[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(`${dir}/${entry.name}`, `${prefix}${entry.name}/`);
      else if (/\.mdx?$/.test(entry.name)) {
        const relative = `${prefix}${entry.name.replace(/\.mdx?$/, '')}`;
        const locale: DocLocale = relative.startsWith('vi/') ? 'vi' : 'en';
        const path = (locale === 'vi' ? relative.slice(3) : relative).replace(/(^|\/)index$/, '');
        const { fields, body } = frontMatter(readFileSync(`${dir}/${entry.name}`, 'utf8'));
        pages.push({
          path,
          locale,
          title: fields.title ?? path,
          description: fields.description ?? '',
          content: body.trim(),
          url: docUrl(path, locale),
        });
      }
    }
  };
  walk(root, '');
  return pages.sort((a, b) => a.locale.localeCompare(b.locale) || a.path.localeCompare(b.path));
}

let cache: DocPage[] | undefined;

/** The pages, read once. Empty when the docs are missing, so the docs tools are simply not offered. */
export function docPages(): DocPage[] {
  if (!cache) {
    const root = docsRoot();
    cache = root ? readDocs(root) : [];
  }
  return cache;
}

const WORD = /[\p{L}\p{N}_-]+/gu;
const words = (text: string) => (text.toLowerCase().match(WORD) ?? []).filter((word) => word.length > 1);

/**
 * Pages ranked by how well they match `query`: each query word counts most in the title, then the
 * description, then a heading, then the text. A page that matches no word is left out.
 */
export function searchDocs(pages: readonly DocPage[], query: string, locale: DocLocale, limit: number) {
  const terms = [...new Set(words(query))];
  if (!terms.length) return [];
  return pages
    .filter((page) => page.locale === locale)
    .map((page) => {
      const title = page.title.toLowerCase();
      const description = page.description.toLowerCase();
      const headings = page.content
        .split('\n')
        .filter((line) => line.startsWith('#'))
        .join('\n')
        .toLowerCase();
      const body = page.content.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (title.includes(term)) score += 8;
        if (description.includes(term)) score += 4;
        if (headings.includes(term)) score += 3;
        if (body.includes(term)) score += 1 + Math.min(body.split(term).length - 2, 4) * 0.25;
      }
      return { page, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.page.path.localeCompare(b.page.path))
    .slice(0, limit)
    .map(({ page }) => ({
      path: page.path,
      title: page.title,
      description: page.description,
      url: page.url,
      excerpt: excerpt(page.content, terms),
    }));
}

/** About 300 characters of the page around the first query word it contains. */
function excerpt(content: string, terms: string[]): string {
  const lower = content.toLowerCase();
  const at = Math.min(...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0));
  const start = Number.isFinite(at) ? Math.max(0, at - 100) : 0;
  const text = content
    .slice(start, start + 300)
    .replace(/\s+/g, ' ')
    .trim();
  return `${start > 0 ? '…' : ''}${text}${start + 300 < content.length ? '…' : ''}`;
}

const LOCALE = z
  .enum(['en', 'vi'])
  .default('en')
  .describe('Language of the docs: en (default) or vi (Vietnamese). Use vi when the user writes Vietnamese.');

const PAGE_SUMMARY = z.object({
  path: z.string(),
  title: z.string(),
  description: z.string(),
  url: z.string(),
  excerpt: z.string(),
});
const PAGE = z.object({
  path: z.string(),
  locale: z.enum(['en', 'vi']),
  title: z.string(),
  description: z.string(),
  url: z.string(),
  content: z.string(),
});

/** Docs tools are local reads: they change nothing and reach no other system. */
const DOCS_TOOL = { readOnlyHint: true, openWorldHint: false } as const;

export type DocsToolName = 'search_docs' | 'read_doc';
export const DOCS_TOOLS: DocsToolName[] = ['search_docs', 'read_doc'];

/**
 * `search_docs`, `read_doc`, and each page as a resource (`octap://docs/<path>`, `octap://docs/vi/<path>`),
 * offered when the tools are allowed and the pages are there.
 */
export function registerDocs(server: McpServer, allowed: ReadonlySet<string>, pages: readonly DocPage[] = docPages()) {
  if (!pages.length) return;
  const paths = [...new Set(pages.map((page) => page.path))];

  if (allowed.has('search_docs')) {
    server.registerTool(
      'search_docs',
      {
        description:
          'Search the OctaP developer docs (docs.octap.biz): SDK installation and quickstarts, API keys and ' +
          'scopes, sandbox, errors, idempotency, webhooks and signature checks, vouchers, and MCP. Returns the ' +
          'best pages with an excerpt; read one with read_doc. Answer setup questions from these pages, and ' +
          "give the page's url.",
        inputSchema: z
          .object({
            query: z.string().min(1).max(200).describe('What to look for, e.g. "verify webhook signature"'),
            locale: LOCALE,
            limit: z.number().int().min(1).max(10).default(5),
          })
          .strict(),
        outputSchema: z.object({ results: z.array(PAGE_SUMMARY) }),
        annotations: DOCS_TOOL,
      },
      async ({ query, locale, limit }) =>
        result('search_docs', { results: searchDocs(pages, query, locale ?? 'en', limit ?? 5) }, true),
    );
  }

  if (allowed.has('read_doc')) {
    server.registerTool(
      'read_doc',
      {
        description:
          'Read one page of the OctaP developer docs as Markdown, by its path from search_docs (e.g. ' +
          '"guides/receive-webhooks", "get-started/backend-quickstart"). Quote its code and steps as written.',
        inputSchema: z
          .object({
            path: z
              .string()
              .max(200)
              .describe(`The page's path. One of: ${paths.map((path) => path || '(empty: home)').join(', ')}`),
            locale: LOCALE,
          })
          .strict(),
        outputSchema: PAGE,
        annotations: DOCS_TOOL,
      },
      async ({ path, locale }) => {
        // Accept the forms the resources and the site use too: `index` for the home page, `vi/…`.
        const trimmed = path.replace(/^\/+|\/+$/g, '');
        const wantedLocale: DocLocale = /^vi(\/|$)/.test(trimmed) ? 'vi' : (locale ?? 'en');
        const wanted = trimmed.replace(/^vi(\/|$)/, '').replace(/(^|\/)index$/, '');
        const page =
          pages.find((item) => item.path === wanted && item.locale === wantedLocale) ??
          pages.find((item) => item.path === wanted && item.locale === 'en');
        if (!page)
          return {
            isError: true as const,
            content: [
              { type: 'text' as const, text: `No docs page "${path}". Find one with search_docs and use its path.` },
            ],
          };
        const { path: pagePath, locale: pageLocale, title, description, url, content } = page;
        return result('read_doc', { path: pagePath, locale: pageLocale, title, description, url, content }, true);
      },
    );

    for (const page of pages) {
      const name = `docs/${page.locale === 'vi' ? 'vi/' : ''}${page.path || 'index'}`;
      server.registerResource(
        name,
        `octap://${name}`,
        { title: page.title, description: page.description || page.title, mimeType: 'text/markdown' },
        async (uri) =>
          runToolCall('resource_docs', async () => ({
            contents: [{ uri: uri.href, mimeType: 'text/markdown', text: `# ${page.title}\n\n${page.content}` }],
          })),
      );
    }
  }
}
