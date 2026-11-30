// D1-backed compatibility store for the former Cloudflare KV queue.
// Reads legacy KV entries during migration, but all new writes go to D1.
function decodeCursor(value) {
  try { return Math.max(0, Number(atob(String(value || ""))) || 0); } catch { return 0; }
}
function encodeCursor(value) { return btoa(String(value)); }
export function kv(env) {
  const db = env.POSTFLOW3_DB;
  const legacy = env.POSTFLOW3_KV;
  if (!db && !legacy) return null;
  return {
    async get(key, type) {
      let value = null;
      if (db) {
        const row = await db.prepare("SELECT value FROM kv_store WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)").bind(String(key), Date.now()).first();
        if (row) value = row.value;
      }
      if (value === null && legacy) {
        value = await legacy.get(String(key));
        // Keep legacy KV as a read-only fallback. Migrating on every cache miss
        // caused background reads to become D1 row writes during normal requests.
      }
      if (value === null || value === undefined) return null;
      if (type === "json") {
        if (typeof value === "object") return value;
        try { return JSON.parse(value); } catch { return null; }
      }
      return value;
    },
    async put(key, value, options = {}) {
      if (db) {
        const name = String(key);
        const storedValue = String(value);
        const now = Date.now();
        const ttl = Number(options.expirationTtl || 0);
        const expires = ttl > 0 ? now + ttl * 1000 : null;

        // Avoid consuming a D1 row write when a caller repeats an unchanged value.
        // For TTL entries, skip only when the existing expiry still covers almost
        // the full requested TTL, so this optimization never shortens retention.
        const existing = await db.prepare(
          "SELECT value, expires_at FROM kv_store WHERE key = ?"
        ).bind(name).first();
        const expiryStillValid = ttl > 0
          ? Number(existing?.expires_at || 0) >= now + ttl * 1000 - Math.min(60000, ttl * 100)
          : existing?.expires_at == null;
        if (existing && existing.value === storedValue && expiryStillValid) return;

        // UPSERT updates the existing row in place; INSERT OR REPLACE can count
        // as a delete plus insert against D1's daily rows-written allowance.
        await db.prepare(
          "INSERT INTO kv_store (key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at"
        ).bind(name, storedValue, expires, now).run();
        return;
      }
      return legacy.put(String(key), value, options);
    },
    async delete(key) {
      if (db) await db.prepare("DELETE FROM kv_store WHERE key = ?").bind(String(key)).run();
      if (legacy) { try { await legacy.delete(String(key)); } catch {} }
    },
    async list(options = {}) {
      const prefix = String(options.prefix || ""), limit = Math.min(1000, Math.max(1, Number(options.limit || 1000)));
      const offset = decodeCursor(options.cursor);
      const names = new Set();
      if (db) {
        const rows = await db.prepare("SELECT key FROM kv_store WHERE key LIKE ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key").bind(prefix.replace(/[\\%_]/g, "\\$&") + "%", Date.now()).all();
        for (const row of rows.results || []) names.add(row.key);
      }
      if (legacy) {
        let cursor;
        do {
          const page = await legacy.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
          for (const item of page.keys || []) names.add(item.name);
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
      }
      const all = [...names].filter(name => name.startsWith(prefix)).sort();
      const keys = all.slice(offset, offset + limit).map(name => ({ name }));
      const next = offset + keys.length;
      return { keys, list_complete: next >= all.length, ...(next < all.length ? { cursor: encodeCursor(next) } : {}) };
    }
  };
}
