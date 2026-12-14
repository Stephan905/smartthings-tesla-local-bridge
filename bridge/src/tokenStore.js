import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class TokenStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TokenStoreError';
    this.code = code;
  }
}

export class TokenStore {
  constructor(filePath, opts = {}) {
    this.filePath = filePath;
    this.expiryBufferMs = opts.expiryBufferMs ?? 120_000;
    this.now = opts.now ?? (() => Date.now());
    this._cached = null;
    this._refreshPromise = null;
  }

  async load() {
    if (this._cached) {
      return this._cached;
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this._cached = parsed;
      return parsed;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async save(tokenPayload) {
    const nowMs = this.now();
    const expiresInSec = Number(tokenPayload.expires_in);
    const expiresAt =
      Number.isFinite(tokenPayload.expires_at) && tokenPayload.expires_at > 0
        ? tokenPayload.expires_at
        : Number.isFinite(expiresInSec) && expiresInSec > 0
          ? nowMs + expiresInSec * 1000
          : nowMs + 3600 * 1000;

    const record = {
      access_token: tokenPayload.access_token,
      refresh_token: tokenPayload.refresh_token || this._cached?.refresh_token || '',
      token_type: tokenPayload.token_type || 'Bearer',
      scope: tokenPayload.scope || this._cached?.scope || '',
      expires_at: expiresAt,
      updated_at: new Date(nowMs).toISOString()
    };

    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.tokens.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    await fs.writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, this.filePath);
    this._cached = record;
    return record;
  }

  isExpired(tokens) {
    if (!tokens || !tokens.access_token || !Number.isFinite(tokens.expires_at)) {
      return true;
    }
    return tokens.expires_at - this.expiryBufferMs <= this.now();
  }

  async forceRefresh(refreshFn) {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    this._refreshPromise = (async () => {
      const current = await this.load();
      if (!current) {
        throw new TokenStoreError('NO_TOKENS', 'No Tesla OAuth tokens found. Run npm run auth first.');
      }
      if (!current.refresh_token) {
        throw new TokenStoreError('NO_REFRESH_TOKEN', 'Stored Tesla token record is missing refresh_token.');
      }
      const nextPayload = await refreshFn(current.refresh_token);
      if (!nextPayload || !nextPayload.access_token) {
        throw new TokenStoreError('INVALID_REFRESH_RESPONSE', 'Token refresh response did not contain access_token.');
      }
      const saved = await this.save({
        ...nextPayload,
        refresh_token: nextPayload.refresh_token || current.refresh_token
      });
      return saved.access_token;
    })();

    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  async getValidAccessToken(refreshFn) {
    const current = await this.load();
    if (!current) {
      throw new TokenStoreError('NO_TOKENS', 'No Tesla OAuth tokens found. Run npm run auth first.');
    }
    if (!this.isExpired(current)) {
      return current.access_token;
    }
    return this.forceRefresh(refreshFn);
  }
}
