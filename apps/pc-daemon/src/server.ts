import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  DeviceProfile,
  EncryptedPairingOffer,
  Note,
  VaultIdentity,
  mergeNotesByHlc,
} from '@aoknotes/core';

export interface PcDaemonOptions {
  port?: number;
  vaultDir?: string;
  pairingToken?: string;
}

export interface SharedDesktopFileEntry {
  fileName: string;
  savedPath: string;
  sharedAt: number;
  title?: string;
}

export function getLocalLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const addresses: string[] = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push(net.address);
      }
    }
  }
  return addresses.length > 0 ? addresses : ['127.0.0.1'];
}

export function createPcDaemonServer(options: PcDaemonOptions = {}) {
  const vaultDir = options.vaultDir ?? path.join(os.homedir(), '.aoknotes-pc-vault');
  const snapshotsDir = path.join(vaultDir, 'snapshots');
  const sharedDir = path.join(vaultDir, 'shared-from-device');
  const notesFilePath = path.join(vaultDir, 'notes.json');
  const vaultMetaFilePath = path.join(vaultDir, 'vault-meta.json');

  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(snapshotsDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });

  const sseClients = new Set<http.ServerResponse>();
  const sharedHistory: SharedDesktopFileEntry[] = [];
  // Ephemeral zero-knowledge pairing offers (in-memory only, single-use, 5-min TTL)
  const pairingOffers = new Map<string, EncryptedPairingOffer>();
  const claimAttemptsByIp = new Map<string, number[]>();

  function readVaultNotes(): Note[] {
    if (!fs.existsSync(notesFilePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(notesFilePath, 'utf8');
      return JSON.parse(raw) as Note[];
    } catch {
      return [];
    }
  }

  function writeVaultNotes(notes: Note[]): void {
    fs.writeFileSync(notesFilePath, JSON.stringify(notes, null, 2), 'utf8');
  }

  function readVaultMeta(): VaultIdentity | null {
    if (!fs.existsSync(vaultMetaFilePath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(vaultMetaFilePath, 'utf8');
      return JSON.parse(raw) as VaultIdentity;
    } catch {
      return null;
    }
  }

  function writeVaultMeta(meta: VaultIdentity): void {
    fs.writeFileSync(vaultMetaFilePath, JSON.stringify(meta, null, 2), 'utf8');
  }

  function pruneExpiredOffers(now = Date.now()): void {
    for (const [code, offer] of pairingOffers.entries()) {
      if (offer.expiresAt <= now) {
        pairingOffers.delete(code);
      }
    }
  }

  function checkClaimRateLimit(ip: string, now = Date.now()): boolean {
    const windowMs = 60_000;
    const recent = (claimAttemptsByIp.get(ip) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= 15) {
      claimAttemptsByIp.set(ip, recent);
      return false;
    }
    recent.push(now);
    claimAttemptsByIp.set(ip, recent);
    return true;
  }

  function upsertPairedDevice(
    devices: DeviceProfile[],
    incoming: DeviceProfile,
    syncedAt: number
  ): DeviceProfile[] {
    const next = devices.filter((d) => d.deviceId !== incoming.deviceId);
    next.unshift({
      ...incoming,
      lastSyncedAt: syncedAt,
    });
    return next;
  }

  function broadcastEvent(eventName: string, payload: unknown): void {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve((text ? JSON.parse(text) : {}) as T);
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    // Enable CORS for local Web & Mobile apps
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, DELETE, OPTIONS, PROPFIND'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-AOK-Pairing-Token'
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url?.split('?')[0] ?? '/';

    if (options.pairingToken) {
      const provided = req.headers['x-aok-pairing-token'];
      // Allow SSE stream & zero-knowledge pairing claim (protected by single-use shortCode + PBKDF2 AES-GCM envelope)
      if (
        provided !== options.pairingToken &&
        url !== '/api/events' &&
        url !== '/api/pairing/claim'
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid pairing token' }));
        return;
      }
    }

    try {
      if (req.method === 'GET' && url === '/api/status') {
        const notes = readVaultNotes();
        const meta = readVaultMeta();
        const snapshots = fs.existsSync(snapshotsDir) ? fs.readdirSync(snapshotsDir) : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            online: true,
            hostname: os.hostname(),
            lanAddresses: getLocalLanAddresses(),
            vaultPath: vaultDir,
            noteCount: notes.filter((n) => n.status !== 'deleted').length,
            snapshotCount: snapshots.length,
            sharedFiles: sharedHistory.slice(0, 10),
            vaultId: meta?.vaultId,
            vaultName: meta?.vaultName,
            safeKeyFingerprint: meta?.safeKeyFingerprint,
            pairedDevices: meta?.pairedDevices ?? [],
          })
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/pairing/offer') {
        const body = await readJsonBody<{ offer?: EncryptedPairingOffer }>(req);
        const offer = body.offer;
        if (
          !offer ||
          typeof offer.shortCode !== 'string' ||
          typeof offer.vaultId !== 'string' ||
          typeof offer.saltBase64 !== 'string' ||
          typeof offer.ivBase64 !== 'string' ||
          typeof offer.ciphertextBase64 !== 'string'
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid encrypted pairing offer.' }));
          return;
        }

        const now = Date.now();
        pruneExpiredOffers(now);
        const normalizedCode = offer.shortCode.trim().toUpperCase();
        const clampedExpiresAt = Math.min(
          offer.expiresAt || now + 5 * 60_000,
          now + 10 * 60_000
        );

        // Cap in-memory offers to 5 active entries
        if (pairingOffers.size >= 5) {
          const oldestKey = pairingOffers.keys().next().value;
          if (oldestKey) pairingOffers.delete(oldestKey);
        }

        const storedOffer: EncryptedPairingOffer = {
          ...offer,
          shortCode: normalizedCode,
          expiresAt: clampedExpiresAt,
        };
        pairingOffers.set(normalizedCode, storedOffer);

        // Initialize daemon vault metadata if not yet bound to a vault
        const currentMeta = readVaultMeta();
        if (!currentMeta) {
          writeVaultMeta({
            vaultId: offer.vaultId,
            vaultName: 'My AOKnotes Vault',
            createdAt: now,
            pairedDevices: [],
          });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            shortCode: normalizedCode,
            expiresAt: clampedExpiresAt,
          })
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/pairing/claim') {
        const remoteIp = req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        if (!checkClaimRateLimit(remoteIp, now)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Too many pairing attempts. Wait 1 minute and try again.' }));
          return;
        }

        const body = await readJsonBody<{ shortCode?: string }>(req);
        const normalizedCode = (body.shortCode || '').trim().toUpperCase();
        if (!normalizedCode) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Pairing shortCode is required.' }));
          return;
        }

        const offer = pairingOffers.get(normalizedCode);
        if (!offer) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Pairing code not found or already used.' }));
          return;
        }

        // Single-use atomic burn
        pairingOffers.delete(normalizedCode);

        if (offer.expiresAt <= now) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'Pairing code expired. Generate a fresh code on your paired device.',
            })
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ offer }));
        return;
      }

      if (req.method === 'GET' && url === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'POST' && (url === '/api/sync' || url === '/sync')) {
        const body = await readJsonBody<{
          notes?: Note[];
          cursor?: string;
          vaultId?: string;
          vaultName?: string;
          device?: DeviceProfile;
          safeKeyFingerprint?: string;
        }>(req);

        const syncedAt = Date.now();
        let meta = readVaultMeta();

        if (meta && body.vaultId && body.vaultId !== meta.vaultId) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'VAULT_MISMATCH',
              daemonVaultId: meta.vaultId,
              daemonSafeKeyFingerprint: meta.safeKeyFingerprint,
            })
          );
          return;
        }

        if (!meta && body.vaultId) {
          meta = {
            vaultId: body.vaultId,
            vaultName: body.vaultName || 'My AOKnotes Vault',
            createdAt: syncedAt,
            safeKeyFingerprint: body.safeKeyFingerprint,
            pairedDevices: body.device
              ? [{ ...body.device, lastSyncedAt: syncedAt }]
              : [],
          };
          writeVaultMeta(meta);
        } else if (meta) {
          let metaChanged = false;
          if (!meta.safeKeyFingerprint && body.safeKeyFingerprint) {
            meta = { ...meta, safeKeyFingerprint: body.safeKeyFingerprint };
            metaChanged = true;
          }
          if (body.device && body.device.deviceId) {
            meta = {
              ...meta,
              pairedDevices: upsertPairedDevice(meta.pairedDevices, body.device, syncedAt),
            };
            metaChanged = true;
          }
          if (metaChanged) {
            writeVaultMeta(meta);
          }
        }

        const incomingNotes = body.notes ?? [];
        const existingNotes = readVaultNotes();

        const { mergedNotes, pushedCount, pulledCount } = mergeNotesByHlc(
          incomingNotes,
          existingNotes
        );
        writeVaultNotes(mergedNotes);

        const cursor = `pc-cursor-${syncedAt}`;

        broadcastEvent('vault-synced', {
          syncedAt,
          noteCount: mergedNotes.filter((n) => n.status !== 'deleted').length,
          vaultId: meta?.vaultId,
          deviceId: body.device?.deviceId,
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            mergedNotes,
            cursor,
            pushedCount,
            pulledCount,
            syncedAt,
            vaultMeta: meta ?? undefined,
          })
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/backup/snapshot') {
        const body = await readJsonBody<{ notes?: Note[]; requestedAt?: number }>(req);
        const notesToSave = body.notes ?? readVaultNotes();
        const now = Date.now();

        // Also update the live vault
        const { mergedNotes } = mergeNotesByHlc(notesToSave, readVaultNotes());
        writeVaultNotes(mergedNotes);

        const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
        const fileName = `backup-${stamp}.aok.json`;
        const snapshotPath = path.join(snapshotsDir, fileName);

        fs.writeFileSync(
          snapshotPath,
          JSON.stringify(
            {
              schema: 'aoknotes-pc-snapshot-v1',
              createdAt: now,
              hostname: os.hostname(),
              noteCount: notesToSave.length,
              notes: notesToSave,
            },
            null,
            2
          ),
          'utf8'
        );

        broadcastEvent('snapshot-created', { snapshotPath, syncedAt: now });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            syncedAt: now,
            snapshotPath,
            noteCount: notesToSave.length,
          })
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/share-to-desktop') {
        const body = await readJsonBody<{
          fileName: string;
          content: string;
          noteId?: string;
          title?: string;
        }>(req);

        const safeFileName = path.basename(body.fileName || `shared-note-${Date.now()}.md`);
        const savedPath = path.join(sharedDir, safeFileName);
        fs.writeFileSync(savedPath, body.content ?? '', 'utf8');

        const entry: SharedDesktopFileEntry = {
          fileName: safeFileName,
          savedPath,
          sharedAt: Date.now(),
          title: body.title,
        };
        sharedHistory.unshift(entry);

        broadcastEvent('file-shared-to-desktop', entry);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ savedPath, fileName: safeFileName }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Internal server error',
        })
      );
    }
  });

  return {
    server,
    vaultDir,
    snapshotsDir,
    sharedDir,
    readVaultNotes,
    readVaultMeta,
    getActivePairingOfferCount: () => {
      pruneExpiredOffers();
      return pairingOffers.size;
    },
  };
}
