import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const sources = db.prepare('SELECT id, enabled FROM sources').all();
console.log(`Database ready at ${config.databasePath}`);
console.log(`Sources: ${JSON.stringify(sources)}`);
db.close();
