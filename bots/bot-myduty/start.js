#!/usr/bin/env node
// bot-myduty: forward-only for now (no sheet, no Telegram). See core/forwardOnly.js.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../core/logger.js';
import { startForwardOnly } from '../../core/forwardOnly.js';

const BOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(BOT_DIR, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const BOT_NAME = process.env.BOT_NAME || path.basename(BOT_DIR);
const log = createLogger(BOT_NAME);
log.info(`🟢 ${BOT_NAME} — starting (forward-only)`);
await startForwardOnly({ botDir: BOT_DIR, authDir: path.join(BOT_DIR, 'baileys_auth'), log });
