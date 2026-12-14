import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TokenStore, TokenStoreError } from '../src/tokenStore.js';

test('TokenStore saves atomically with 0600 permissions and enforces expiry buffer', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tesla-tokenstore-'));
  try {
    let nowMs = 1_000_000;
    const tokenPath = path.join(dir, 'nested', 'tokens.json');
    const store = new TokenStore(tokenPath, { expiryBufferMs: 120_000, now: () => nowMs });

    await assert.rejects(() => store.getValidAccessToken(async () => ({})), (err) => {
      assert.equal(err instanceof TokenStoreError, true);
      assert.equal(err.code, 'NO_TOKENS');
      return true;
    });

    await store.save({
      access_token: 'acc-1',
      refresh_token: 'ref-1',
      expires_in: 300
    });

    const stat = await fs.stat(tokenPath);
    assert.equal(stat.mode & 0o777, 0o600);

    // Reload via fresh TokenStore instance
    const reloadedStore = new TokenStore(tokenPath, { expiryBufferMs: 120_000, now: () => nowMs });
    const tok1 = await reloadedStore.getValidAccessToken(async () => {
      throw new Error('Should not refresh while well within validity');
    });
    assert.equal(tok1, 'acc-1');

    // Advance inside the 120s expiry buffer (185s elapsed of 300s -> 115s remaining)
    nowMs += 185_000;
    let refreshCalls = 0;
    const refreshFn = async (rt) => {
      refreshCalls += 1;
      assert.equal(rt, 'ref-1');
      await new Promise((r) => setTimeout(r, 20));
      return { access_token: 'acc-2', expires_in: 600 }; // omits refresh_token -> should preserve ref-1
    };

    const [tA, tB, tC] = await Promise.all([
      reloadedStore.getValidAccessToken(refreshFn),
      reloadedStore.getValidAccessToken(refreshFn),
      reloadedStore.getValidAccessToken(refreshFn)
    ]);

    assert.equal(refreshCalls, 1);
    assert.equal(tA, 'acc-2');
    assert.equal(tB, 'acc-2');
    assert.equal(tC, 'acc-2');

    const stored = JSON.parse(await fs.readFile(tokenPath, 'utf8'));
    assert.equal(stored.refresh_token, 'ref-1');
    assert.equal(stored.access_token, 'acc-2');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
