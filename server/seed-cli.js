import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import { seedIfEmpty } from './seed.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const { db } = openDatabase(dataDir);
const seeded = seedIfEmpty(db);
console.log(seeded ? `Seeded database at ${dataDir}` : `Database at ${dataDir} already initialized`);
db.close();
