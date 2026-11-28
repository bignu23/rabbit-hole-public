import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT_DIR = resolve(import.meta.dirname, '..');

if (existsSync(resolve(ROOT_DIR, '.env'))) {
  process.loadEnvFile(resolve(ROOT_DIR, '.env'));
}

export interface AppConfig {
  databasePath: string;
  port: number;
  host: string;
  adminPassword: string | undefined;
  isProduction: boolean;
  crawlerContact: string | undefined;
  crawlerUrl: string | undefined;
  httpCache: boolean;
  /** Run the in-process ingestion scheduler inside the web server. */
  ingestSchedule: boolean;
  /** YouTube Data API v3 key (D11). Secret: never logged or stored outside .env. */
  youtubeApiKey: string | undefined;
}

function blankToUndefined(value: string | undefined): string | undefined {
  return value && value.trim() !== '' ? value.trim() : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    databasePath: resolve(ROOT_DIR, env.DATABASE_PATH || 'data/rabbit-hole.db'),
    port: Number(env.PORT || 3000),
    host: env.HOST || '127.0.0.1',
    adminPassword: blankToUndefined(env.ADMIN_PASSWORD),
    isProduction: env.NODE_ENV === 'production',
    crawlerContact: blankToUndefined(env.CRAWLER_CONTACT),
    crawlerUrl: blankToUndefined(env.CRAWLER_URL),
    httpCache: env.HTTP_CACHE === '1',
    ingestSchedule: env.INGEST_SCHEDULE === '1',
    youtubeApiKey: blankToUndefined(env.YOUTUBE_API_KEY),
  };
}

export const VERSION = '0.1.0';

/** User-Agent sent to every source. Honest and descriptive, per SOURCES.md §7. */
export function userAgent(config: Pick<AppConfig, 'crawlerContact' | 'crawlerUrl'>): string {
  const details = [config.crawlerUrl, config.crawlerContact].filter(Boolean);
  const suffix =
    details.length > 0 ? details.join('; ') : 'discovery feed prototype; contact not configured';
  return `RabbitHole/${VERSION} (${suffix})`;
}
