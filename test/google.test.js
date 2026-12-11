'use strict';
/* Uji menyeluruh masuk dengan Google + sinkronisasi, memakai server Google tiruan (OAuth + Drive) di komputer ini. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { start } = require('../server');

const { CID, googleTiruan } = require('./helpers/google-tiruan');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-g-'));
const hidup = [];
test.after(async () => { for (const x of hidup) await x.close().catch(() => {}); });

async function perangkat(g, dir = tmp()) {
  const srv = await start({ dataDir: dir, port: 0, google: g.konfig });
  hidup.push(srv);
  const jar = { c: '' };
  const call = async (method, p, body) => {
    const r = await fetch(srv.url + p, { method, redirect: 'manual', headers: { 'X-PGM': '1', 'Content-Type': 'application/json', ...(jar.c ? { Cookie: jar.c } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.getSetCookie(); if (sc.length) { const c = sc[0].split(';')[0]; jar.c = c.endsWith('=') ? '' : c; }
    const ct = r.headers.get('content-type') || '';
    return { code: r.status, ...(ct.includes('json') ? await r.json() : { html: await r.text() }) };
  };
  // Masuk dengan Google seperti yang dilakukan tampilan: mulai -> (browser) callback -> tunggu.
  const masuk = async ({ ingat = true, kode = 'kode-sah' } = {}) => {
    const m = await call('POST', '/api/google/mulai', { ingat });
    assert.equal(m.code, 200);
    const u = new URL(m.url);
    assert.equal(u.origin + u.pathname, g.base + '/auth');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('scope').includes('drive.appdata'));
    assert.equal(u.searchParams.get('redirect_uri'), srv.url + '/api/google/callback');
    assert.equal((await call('GET', '/api/google/tunggu?poll=' + m.poll)).status, 'menunggu');
    const cb = await fetch(`${srv.url}/api/google/callback?state=${u.searchParams.get('state')}&code=${kode}`); // browser eksternal: tanpa cookie
    assert.equal(cb.status, 200);
    return { cb: await cb.text(), tunggu: await call('GET', '/api/google/tunggu?poll=' + m.poll) };
  };
  return { srv, call, masuk, dir };
}

test('login Google: sesi dibuat, database terpisah per akun, data tersinkron ke Drive, perangkat kedua mengunduhnya', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const A = await perangkat(g);
  assert.equal((await A.call('GET', '/api/publik')).google.dikonfigurasi, true);
  assert.equal((await A.call('GET', '/api/state')).code, 401);
  const r = await A.masuk();
  assert.match(r.cb, /Berhasil masuk/);
  assert.equal(r.tunggu.status, 'selesai');
  assert.equal(r.tunggu.email, 'usman@gmail.com');
  const pub = await A.call('GET', '/api/publik');
  assert.equal(pub.masuk, true); assert.equal(pub.jenis, 'google'); assert.equal(pub.email, 'usman@gmail.com');
  const k = await A.call('POST', '/api/kelas', { nama: 'XI TKJ 1' });
  assert.equal(k.code, 200);
  await A.call('POST', '/api/mapel', { nama: 'Informatika' });
  const sy = await A.call('POST', '/api/sync/sekarang');
  assert.equal(sy.code, 200); assert.equal(sy.aktif, true);
  assert.equal((await A.call('GET', '/api/sync/status')).status, 'ok');
  assert.equal(g.st.unggah >= 1, true, 'data sudah di Drive');

  // komputer lain, masuk dengan akun Google yang sama: data muncul sendiri
  const B = await perangkat(g);
  const rb = await B.masuk();
  assert.equal(rb.tunggu.status, 'selesai');
  const st = await B.call('GET', '/api/state');
  assert.deepEqual(st.state.kelas.map((x) => x.nama), ['XI TKJ 1']);
  assert.deepEqual(st.state.mapel.map((x) => x.nama), ['Informatika']);
});

test('akun Google berbeda tidak melihat data satu sama lain', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const A = await perangkat(g);
  await A.masuk(); await A.call('POST', '/api/kelas', { nama: 'Rahasia A' }); await A.call('POST', '/api/sync/sekarang');
  g.st.profil = { sub: 'g-222', email: 'ani@gmail.com', name: 'Ani' };
  const B = await perangkat(g);
  await B.masuk();
  assert.deepEqual((await B.call('GET', '/api/state')).state.kelas, []);
});

test('"Lanjutkan sebagai" memakai akun yang diingat tanpa browser; keluar + lupakan mencabut izin', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const dir = tmp();
  let A = await perangkat(g, dir);
  const r = await A.masuk({ ingat: true });
  await A.call('POST', '/api/kelas', { nama: 'XI A' });
  await A.srv.close();
  assert.ok(g.st.unggah >= 1, 'perubahan terakhir terkirim saat aplikasi ditutup');
  assert.ok(!fs.readFileSync(path.join(dir, 'google-akun.json'), 'utf8').includes('rt-g-111') || fs.readFileSync(path.join(dir, 'google-akun.json'), 'utf8').includes('p:'), 'token tidak disimpan sebagai teks biasa');

  A = await perangkat(g, dir);
  const pub = await A.call('GET', '/api/publik');
  assert.equal(pub.google.akun.length, 1);
  const lanjut = await A.call('POST', '/api/google/lanjut', { id: pub.google.akun[0].id });
  assert.equal(lanjut.code, 200);
  assert.deepEqual((await A.call('GET', '/api/state')).state.kelas.map((x) => x.nama), ['XI A'], 'data lokal akun itu langsung ada, tanpa internet');
  assert.equal((await A.call('POST', '/api/logout', { lupakan: true })).code, 200);
  assert.equal(g.st.revoked.length, 1);
  assert.equal((await A.call('GET', '/api/publik')).google.akun.length, 0);
  assert.equal((await A.call('GET', '/api/state')).code, 401);
});

test('tidak mencentang "ingat": akun tidak tersimpan di komputer', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const A = await perangkat(g);
  await A.masuk({ ingat: false });
  assert.equal((await A.call('GET', '/api/publik')).google.akun.length, 0);
});

test('keamanan: kode salah, state tidak dikenal, izin Drive tidak diberikan, dan callback tidak bisa dipakai ulang', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const A = await perangkat(g);
  const salah = await A.masuk({ kode: 'kode-palsu' });
  assert.match(salah.cb, /Gagal masuk/);
  assert.equal(salah.tunggu.status, 'gagal');
  assert.equal((await A.call('GET', '/api/state')).code, 401, 'tidak ada sesi');
  const x = await fetch(`${A.srv.url}/api/google/callback?state=tebakan&code=kode-sah`);
  assert.match(await x.text(), /Gagal masuk/);
  g.st.scope = 'openid email profile';
  const tanpaIzin = await A.masuk();
  assert.equal(tanpaIzin.tunggu.status, 'gagal');
  assert.match(tanpaIzin.tunggu.error, /Drive/);
  g.st.scope = 'openid email profile https://www.googleapis.com/auth/drive.appdata';
  const m = await A.call('POST', '/api/google/mulai', {});
  const st = new URL(m.url).searchParams.get('state');
  await fetch(`${A.srv.url}/api/google/callback?state=${st}&code=kode-sah`);
  const ulang = await fetch(`${A.srv.url}/api/google/callback?state=${st}&code=kode-sah`);
  assert.match(await ulang.text(), /Gagal masuk/, 'state sekali pakai');
  // yang tidak memegang kunci "poll" tidak bisa mengambil sesi
  assert.equal((await A.call('GET', '/api/google/tunggu?poll=tebakan')).code, 404);
});

test('akun Google tidak bisa memakai rute kata sandi lokal; akun lokal tetap berjalan seperti semula', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const A = await perangkat(g);
  await A.masuk();
  assert.equal((await A.call('PUT', '/api/akun/sandi', { lama: 'a', baru: 'b' })).code, 400);
  const jar = await perangkat(g);
  const d = await jar.call('POST', '/api/daftar', { nama: 'guru', sandi: 'Sandi-Uji-123' });
  assert.equal(d.code, 200);
  assert.equal((await jar.call('POST', '/api/kelas', { nama: 'Lokal' })).code, 200);
  assert.equal((await jar.call('GET', '/api/sync/status')).aktif, false);
});

test('salin data akun lokal lama ke akun Google yang masih kosong (butuh kata sandi lokal)', async () => {
  const g = await googleTiruan(); hidup.push(g);
  const dir = tmp(), A = await perangkat(g, dir);
  await A.call('POST', '/api/daftar', { nama: 'guru', sandi: 'Sandi-Uji-123' });
  await A.call('POST', '/api/kelas', { nama: 'Data Lama' });
  await A.call('POST', '/api/logout');
  await A.masuk();
  assert.deepEqual((await A.call('GET', '/api/state')).state.kelas, []);
  assert.equal((await A.call('POST', '/api/sync/salin-lokal', { sandi: 'salah-salah' })).code, 401);
  const ok = await A.call('POST', '/api/sync/salin-lokal', { sandi: 'Sandi-Uji-123' });
  assert.equal(ok.code, 200);
  assert.deepEqual(ok.state.kelas.map((x) => x.nama), ['Data Lama']);
  assert.equal((await A.call('POST', '/api/sync/salin-lokal', { sandi: 'Sandi-Uji-123' })).code, 409, 'tidak boleh menimpa akun yang sudah berisi');
});

test('Google tidak dikonfigurasi: aplikasi tetap jalan dan tombol Google tidak aktif', async () => {
  const srv = await start({ dataDir: tmp(), port: 0, google: null });
  hidup.push(srv);
  const r = await (await fetch(srv.url + '/api/publik')).json();
  assert.equal(r.google.dikonfigurasi, false);
  const m = await fetch(srv.url + '/api/google/mulai', { method: 'POST', headers: { 'X-PGM': '1', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(m.status, 400);
});
