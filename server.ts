import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(__dirname, 'data');
const RSVPS_FILE = path.join(DATA_DIR, 'rsvps.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

interface RsvpRecord {
  id: string;
  guestName: string;
  mobileNumber: string;
  guestCount: number;
  attending: 'yes' | 'no';
  message: string;
  createdAt: string;
}

interface WeddingSettings {
  dinnerTime: string;
  dinnerConfirmed: boolean;
  updatedAt: string;
}

const DEFAULT_SETTINGS: WeddingSettings = {
  dinnerTime: '11:00 PM to 4:00 PM onwards',
  dinnerConfirmed: false,
  updatedAt: new Date().toISOString(),
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) {
      return fallback;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error(`Failed to read ${filePath}:`, err);
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown) {
  ensureDataDir();
  const tempPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tempPath, filePath);
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeMessage(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

async function startServer() {
  ensureDataDir();
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Fetch wedding editable settings (e.g., dinner schedule)
  app.get('/api/settings', (_req, res) => {
    const settings = readJsonFile<WeddingSettings>(SETTINGS_FILE, DEFAULT_SETTINGS);
    res.json(settings);
  });

  // Update dinner timing (editable by family until final timing is confirmed)
  app.patch('/api/settings', (req, res) => {
    const dinnerTime = sanitizeText(req.body?.dinnerTime, 120);
    const dinnerConfirmed = Boolean(req.body?.dinnerConfirmed);

    if (!dinnerTime || dinnerTime.length < 3) {
      res.status(400).json({ error: 'Please enter a valid dinner schedule timing.' });
      return;
    }

    const updated: WeddingSettings = {
      dinnerTime,
      dinnerConfirmed,
      updatedAt: new Date().toISOString(),
    };

    try {
      writeJsonAtomic(SETTINGS_FILE, updated);
      res.json(updated);
    } catch (err) {
      console.error('Failed to persist settings:', err);
      res.status(500).json({ error: 'Unable to save schedule update right now.' });
    }
  });

  // Fetch saved RSVPs and real summary totals
  app.get('/api/rsvps', (_req, res) => {
    const records = readJsonFile<RsvpRecord[]>(RSVPS_FILE, []);
    const attendingRecords = records.filter((r) => r.attending === 'yes');
    const summary = {
      totalResponses: records.length,
      attendingResponses: attendingRecords.length,
      declinedResponses: records.length - attendingRecords.length,
      totalGuestsAttending: attendingRecords.reduce((sum, r) => sum + (Number(r.guestCount) || 0), 0),
    };
    res.json({ rsvps: records, summary });
  });

  // Submit and persist a new RSVP
  app.post('/api/rsvps', (req, res) => {
    const guestName = sanitizeText(req.body?.guestName, 100);
    const mobileRaw = sanitizeText(req.body?.mobileNumber, 20);
    const mobileDigits = mobileRaw.replace(/\D/g, '');
    const attending = req.body?.attending === 'yes' ? 'yes' : req.body?.attending === 'no' ? 'no' : null;
    const rawGuestCount = Number(req.body?.guestCount);
    const message = sanitizeMessage(req.body?.message, 600);

    if (guestName.length < 2) {
      res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
      return;
    }

    if (mobileDigits.length < 10 || mobileDigits.length > 15) {
      res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
      return;
    }

    if (!attending) {
      res.status(400).json({ error: 'Please indicate whether you will be attending.' });
      return;
    }

    const guestCount =
      attending === 'yes'
        ? Math.min(20, Math.max(1, Number.isFinite(rawGuestCount) ? Math.round(rawGuestCount) : 1))
        : 0;

    const newRecord: RsvpRecord = {
      id: crypto.randomUUID(),
      guestName,
      mobileNumber: mobileRaw,
      guestCount,
      attending,
      message,
      createdAt: new Date().toISOString(),
    };

    try {
      const existing = readJsonFile<RsvpRecord[]>(RSVPS_FILE, []);
      const updated = [newRecord, ...existing];
      writeJsonAtomic(RSVPS_FILE, updated);
      res.status(201).json({
        saved: true,
        rsvp: newRecord,
      });
    } catch (err) {
      console.error('Failed to save RSVP:', err);
      res.status(500).json({
        saved: false,
        error: 'We could not save your RSVP on the server. Please try again or send via WhatsApp.',
      });
    }
  });

  // Mount Vite middleware in dev, static assets in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Wedding invitation server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
