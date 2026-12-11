'use strict';
/*
 * Akses Google tanpa pustaka tambahan (hanya fetch bawaan Node):
 * - Masuk lewat OAuth 2.0 untuk aplikasi desktop (PKCE, alamat balik 127.0.0.1)
 * - Penyimpanan di folder tersembunyi aplikasi di Google Drive (scope drive.appdata):
 *   aplikasi hanya bisa melihat file miliknya sendiri, bukan file lain di Drive pengguna.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCOPE = 'openid email profile https://www.googleapis.com/auth/drive.appdata';
const SCOPE_DRIVE = 'https://www.googleapis.com/auth/drive.appdata';
const NAMA_FILE = 'penilaian-sync.db.gz';
const TIMEOUT = 30000;

class GoogleError extends Error {
  constructor(jenis, pesan, status) { super(pesan); this.jenis = jenis; this.status = status; }
}

/* ---------- konfigurasi ---------- */
// Boleh memakai berkas JSON yang diunduh langsung dari Google Cloud Console (berisi "installed"), atau format sederhana.
function muatKonfig(lokasi = []) {
  const dasar = { auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth', token_uri: 'https://oauth2.googleapis.com/token', revoke_uri: 'https://oauth2.googleapis.com/revoke', api_uri: 'https://www.googleapis.com' };
  if (process.env.GOOGLE_CLIENT_ID) return { ...dasar, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET || '' };
  for (const f of lokasi) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8')), c = j.installed || j.web || j;
      if (c && typeof c.client_id === 'string' && c.client_id.includes('.')) return { ...dasar, ...c, client_secret: c.client_secret || '' };
    } catch { /* berkas tidak ada atau rusak: coba lokasi berikutnya */ }
  }
  return null;
}

/* ---------- penyimpanan token di komputer ---------- */
// Token penyegar disimpan terenkripsi bila pembungkus (mis. Electron safeStorage) tersedia.
class TokenStore {
  constructor(file, enkripsi) {
    this.file = file;
    this.enk = enkripsi || { enc: (s) => 'p:' + Buffer.from(s).toString('base64'), dec: (s) => Buffer.from(String(s).slice(2), 'base64').toString() };
  }
  #baca() { try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); return j && j.akun && typeof j.akun === 'object' ? j.akun : {}; } catch { return {}; } }
  #tulis(akun) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ akun }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  daftar() { return Object.values(this.#baca()).map((a) => ({ id: a.id, email: a.email, nama: a.nama })).filter((a) => a.id && a.email); }
  ambil(id) {
    const a = this.#baca()[id];
    if (!a || !a.refresh) return null;
    try { return { id: a.id, email: a.email, nama: a.nama, refresh: this.enk.dec(a.refresh) }; } catch { return null; }
  }
  simpan({ id, email, nama, refresh }) { const m = this.#baca(); m[id] = { id, email, nama, refresh: this.enk.enc(refresh) }; this.#tulis(m); }
  hapus(id) { const m = this.#baca(); if (m[id]) { delete m[id]; this.#tulis(m); } }
}

/* ---------- OAuth ---------- */
const b64u = (b) => Buffer.from(b).toString('base64url');
function buatPkce() { const verifier = b64u(crypto.randomBytes(48)); return { verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) }; }

async function http(url, init = {}) {
  let r;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeout || TIMEOUT) }); }
  catch (e) { throw new GoogleError('offline', 'Tidak bisa terhubung ke Google. Periksa koneksi internet.'); }
  return r;
}

class Oauth {
  constructor(konfig) { this.k = konfig; }
  url({ redirect, state, challenge }) {
    const q = new URLSearchParams({ client_id: this.k.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE, state, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'select_account consent' });
    return this.k.auth_uri + '?' + q;
  }
  async #token(form) {
    const body = new URLSearchParams({ client_id: this.k.client_id, ...(this.k.client_secret ? { client_secret: this.k.client_secret } : {}), ...form });
    const r = await http(this.k.token_uri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    let j = {}; try { j = await r.json(); } catch { /* respons bukan JSON */ }
    if (!r.ok) {
      if (j.error === 'invalid_grant') throw new GoogleError('masuk', 'Izin akun Google sudah dicabut atau kedaluwarsa. Masuk ulang.', r.status);
      throw new GoogleError('galat', 'Google menolak permintaan masuk: ' + (j.error_description || j.error || r.status), r.status);
    }
    return j;
  }
  async tukar(code, verifier, redirect) {
    const j = await this.#token({ code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code' });
    if (!String(j.scope || '').split(' ').includes(SCOPE_DRIVE)) throw new GoogleError('izin', 'Izin penyimpanan Google Drive tidak diberikan. Ulangi masuk dan centang izin tersebut.');
    if (!j.refresh_token) throw new GoogleError('galat', 'Google tidak memberi izin akses berkelanjutan. Ulangi masuk.');
    return { access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, refresh: j.refresh_token, profil: this.profil(j.id_token) };
  }
  async segarkan(refresh) {
    const j = await this.#token({ refresh_token: refresh, grant_type: 'refresh_token' });
    return { access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  }
  // id_token diterima langsung dari Google lewat HTTPS, jadi cukup diperiksa isinya (penerima, penerbit, kedaluwarsa).
  profil(idToken) {
    let p;
    try { p = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')); } catch { throw new GoogleError('galat', 'Identitas Google tidak terbaca'); }
    if (p.aud !== this.k.client_id) throw new GoogleError('galat', 'Identitas Google bukan untuk aplikasi ini');
    if (!['https://accounts.google.com', 'accounts.google.com'].includes(p.iss) && !this.k.longgar) throw new GoogleError('galat', 'Penerbit identitas tidak dikenal');
    if (!p.sub || !p.email || p.email_verified === false) throw new GoogleError('galat', 'Email Google belum terverifikasi');
    return { sub: String(p.sub), email: String(p.email).toLowerCase(), nama: String(p.name || p.email).slice(0, 80) };
  }
  async cabut(token) { try { await http(this.k.revoke_uri + '?token=' + encodeURIComponent(token), { method: 'POST', timeout: 8000 }); } catch { /* upaya terbaik */ } }
}

/* ---------- Google Drive (folder appData) ---------- */
class Drive {
  constructor(konfig) { this.api = (konfig && konfig.api_uri) || 'https://www.googleapis.com'; }
  async #minta(token, url, init = {}) {
    const r = await http(url, { ...init, headers: { Authorization: 'Bearer ' + token, ...(init.headers || {}) } });
    if (r.ok) return r;
    let j = {}; try { j = await r.json(); } catch { /* bukan JSON */ }
    const alasan = (j.error && (j.error.errors && j.error.errors[0] && j.error.errors[0].reason || j.error.status)) || '';
    if (r.status === 401) throw new GoogleError('masuk', 'Sesi Google berakhir. Masuk ulang.', 401);
    if (r.status === 403 && /storageQuota/i.test(alasan)) throw new GoogleError('penuh', 'Penyimpanan Google Drive penuh.', 403);
    if (r.status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(JSON.stringify(j))) throw new GoogleError('galat', 'Google Drive API belum diaktifkan di project Google Cloud.', 403);
    if (r.status === 403 || r.status === 429) throw new GoogleError('sibuk', 'Google membatasi permintaan sementara. Akan dicoba lagi.', r.status);
    throw new GoogleError(r.status >= 500 ? 'sibuk' : 'galat', 'Google Drive menolak permintaan (' + (alasan || r.status) + ')', r.status);
  }
  // Mengembalikan file sinkronisasi tertua (bila ada ganda, semua perangkat memilih file yang sama).
  async cari(token) {
    const q = new URLSearchParams({ spaces: 'appDataFolder', q: `name='${NAMA_FILE}' and trashed=false`, fields: 'files(id,size,createdTime,modifiedTime,appProperties)', orderBy: 'createdTime', pageSize: '10' });
    const j = await (await this.#minta(token, `${this.api}/drive/v3/files?${q}`)).json();
    const f = (j.files || [])[0];
    if (!f) return null;
    const p = f.appProperties || {};
    return { id: f.id, hash: p.h || null, skema: Number(p.skema || 0), perangkat: p.perangkat || '', waktu: f.modifiedTime };
  }
  async unduh(token, id) { return Buffer.from(await (await this.#minta(token, `${this.api}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { timeout: 120000 })).arrayBuffer()); }
  async unggah(token, id, isi, props) {
    const b = 'pgm' + crypto.randomBytes(12).toString('hex');
    const meta = JSON.stringify(id ? { appProperties: props } : { name: NAMA_FILE, parents: ['appDataFolder'], appProperties: props });
    const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/gzip\r\n\r\n`), isi, Buffer.from(`\r\n--${b}--`)]);
    const url = `${this.api}/upload/drive/v3/files${id ? '/' + encodeURIComponent(id) : ''}?uploadType=multipart&fields=id`;
    const j = await (await this.#minta(token, url, { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body, timeout: 120000 })).json();
    return j.id;
  }
}

module.exports = { SCOPE, GoogleError, muatKonfig, TokenStore, Oauth, Drive, buatPkce };
