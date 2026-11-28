import type { DB } from './index.ts';
import { SOURCE_DEFINITIONS, type SourceDefinition } from '../sources/definitions.ts';

/**
 * Upsert source definitions from code into the database. Static fields are overwritten;
 * runtime state (enabled, cursor, failure count) is preserved.
 */
export function syncSources(db: DB, definitions: SourceDefinition[] = SOURCE_DEFINITIONS): void {
  const upsert = db.prepare(`
    INSERT INTO sources (id, name, homepage_url, adapter, kind, weight, trust_tier, default_region, default_language, config, enabled)
    VALUES (@id, @name, @homepageUrl, @adapter, @kind, @weight, @trustTier, @defaultRegion, @defaultLanguage, @config, @enabled)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, homepage_url = excluded.homepage_url, adapter = excluded.adapter,
      kind = excluded.kind, weight = excluded.weight, trust_tier = excluded.trust_tier,
      default_region = excluded.default_region, default_language = excluded.default_language,
      config = excluded.config`);
  db.transaction(() => {
    for (const d of definitions) {
      upsert.run({
        ...d,
        enabled: d.enabled === false ? 0 : 1,
        defaultRegion: d.defaultRegion ?? null,
        defaultLanguage: d.defaultLanguage ?? null,
        config: JSON.stringify(d.config),
      });
    }
  })();
}
