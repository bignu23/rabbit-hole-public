/**
 * Record a real HTTP response as a test fixture.
 * Usage: npx tsx scripts/record-fixture.ts <relative/out/path> <url> [--head] [--items=N]
 *   --head     keep only the HTML <head> (page metadata fixtures)
 *   --items=N  keep only the first N <item>/<entry> elements of a feed
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT_DIR, loadConfig, userAgent } from '../src/config.ts';

const [out, url, ...flags] = process.argv.slice(2);
if (!out || !url) throw new Error('usage: <out> <url> [--head] [--items=N]');
const res = await fetch(url, { headers: { 'user-agent': userAgent(loadConfig()) } });
if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
let body = await res.text();
if (flags.includes('--head')) {
  const end = body.search(/<\/head>/i);
  body =
    (end > 0 ? body.slice(0, end) : body.slice(0, 50_000)) +
    '</head><body>(body omitted)</body></html>';
}
const items = Number(flags.find((f) => f.startsWith('--items='))?.split('=')[1] ?? 0);
if (items > 0) {
  const tag = /<entry[\s>]/.test(body) ? 'entry' : 'item';
  const parts = body.split(new RegExp(`(?=<${tag}[\\s>])`));
  const head = parts[0]!;
  const kept = parts
    .slice(1, items + 1)
    .map((p, i, a) =>
      i === a.length - 1 ? p.replace(new RegExp(`(</${tag}>)[\\s\\S]*$`), '$1') : p,
    );
  const closing = tag === 'entry' ? '</feed>' : '</channel></rss>';
  body = head + kept.join('') + '\n' + closing;
}
const path = join(ROOT_DIR, 'tests/fixtures', out);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, body);
console.log(`wrote tests/fixtures/${out} (${body.length} bytes)`);
