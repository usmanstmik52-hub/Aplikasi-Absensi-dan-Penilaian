'use strict';
/* Google tiruan (OAuth + Drive folder appData) untuk pengujian, berjalan di komputer ini tanpa internet. */
const assert = require('node:assert/strict');
const http = require('node:http');

const CID = 'uji-123.apps.googleusercontent.com';
const jwt = (p) => 'x.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.y';

// Google tiruan: /token, /revoke, dan Drive (daftar, unduh, unggah multipart) dengan folder appData per pengguna.
async function googleTiruan() {
  const st = { files: {}, next: 1, refresh: {}, access: {}, revoked: [], profil: { sub: 'g-111', email: 'Usman@Gmail.com', name: 'Usman' }, scope: 'openid email profile https://www.googleapis.com/auth/drive.appdata', unggah: 0 };
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), url = new URL(req.url, 'http://x');
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/auth') { const u = new URL(url.searchParams.get('redirect_uri')); u.searchParams.set('code', 'kode-sah'); u.searchParams.set('state', url.searchParams.get('state')); res.writeHead(302, { Location: u.href }); return res.end(); }
    if (url.pathname === '/token') {
      const f = new URLSearchParams(body.toString());
      if (f.get('client_id') !== CID) return json(401, { error: 'invalid_client' });
      if (f.get('grant_type') === 'authorization_code') {
        if (f.get('code') !== 'kode-sah' || !f.get('code_verifier')) return json(400, { error: 'invalid_grant' });
        const sub = st.profil.sub, rt = 'rt-' + sub, at = 'at-' + st.next++;
        st.refresh[rt] = sub; st.access[at] = sub;
        return json(200, { access_token: at, refresh_token: rt, expires_in: 3600, scope: st.scope, id_token: jwt({ iss: 'https://accounts.google.com', aud: CID, sub, email: st.profil.email, name: st.profil.name, email_verified: true }) });
      }
      if (f.get('grant_type') === 'refresh_token') {
        const sub = st.refresh[f.get('refresh_token')];
        if (!sub) return json(400, { error: 'invalid_grant' });
        const at = 'at-' + st.next++; st.access[at] = sub; return json(200, { access_token: at, expires_in: 3600 });
      }
    }
    if (url.pathname === '/revoke') { st.revoked.push(url.searchParams.get('token')); delete st.refresh[url.searchParams.get('token')]; return json(200, {}); }
    const sub = st.access[String(req.headers.authorization || '').replace('Bearer ', '')];
    if (!sub) return json(401, { error: { status: 'UNAUTHENTICATED' } });
    const mine = (st.files[sub] = st.files[sub] || {});
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const list = Object.entries(mine).map(([id, f]) => ({ id, createdTime: f.c, appProperties: f.p }));
      return json(200, { files: list });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (m && req.method === 'GET') { res.writeHead(200); return res.end(mine[m[1]].d); }
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const ct = req.headers['content-type'], b = '--' + /boundary=(.+)$/.exec(ct)[1];
      const txt = body.toString('latin1'), i1 = txt.indexOf('\r\n\r\n') + 4, e1 = txt.indexOf('\r\n' + b, i1);
      const meta = JSON.parse(Buffer.from(txt.slice(i1, e1), 'latin1').toString('utf8'));
      const i2 = txt.indexOf('\r\n\r\n', e1) + 4, e2 = txt.lastIndexOf('\r\n' + b);
      const data = body.subarray(i2, e2);
      const mm = /\/files\/([^/?]+)/.exec(url.pathname);
      const id = mm ? mm[1] : 'f' + st.next++;
      if (req.method === 'POST') { assert.deepEqual(meta.parents, ['appDataFolder']); mine[id] = { c: new Date().toISOString(), p: meta.appProperties, d: data }; }
      else mine[id] = { ...mine[id], p: meta.appProperties, d: data };
      st.unggah++;
      return json(200, { id });
    }
    json(404, { error: 'tidak ada' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { st, base, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }),
    konfig: { client_id: CID, client_secret: 'rahasia', auth_uri: base + '/auth', token_uri: base + '/token', revoke_uri: base + '/revoke', api_uri: base } };
}

module.exports = { CID, googleTiruan };
