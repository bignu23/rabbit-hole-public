import { join } from 'node:path';
import { ROOT_DIR, userAgent, type AppConfig } from '../config.ts';
import { HttpClient } from './client.ts';

export function createHttpClient(
  config: AppConfig,
  onEvent?: (event: string, data: Record<string, unknown>) => void,
) {
  return new HttpClient({
    userAgent: userAgent(config),
    cacheDir:
      config.httpCache && !config.isProduction ? join(ROOT_DIR, '.cache', 'http') : undefined,
    onEvent,
  });
}
