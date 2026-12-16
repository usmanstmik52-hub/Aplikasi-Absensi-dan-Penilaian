'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { start } = require('../server');
const opened = [];
test.after(async () => { for (const s of opened) await s.close().catch(() => {}); });

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-'));
const USER = 'guru', SANDI = 'Sandi-Uji-123';
// Menjalankan server uji. Secara bawaan langsung masuk (daftar bila akun belum ada) dan membawa cookie sesi di setiap permintaan.
// Dengan { auth: false } klien dibuat tanpa sesi, untuk menguji gerbang login.
async function boot(dir = tmp(), { auth = true } = {}) {
  const srv = await start({ dataDir: dir, port: 0 });
  opened.push(srv);
  const jar = { cookie: '' };
  const call = async (method, p, body, extra = {}) => {
    const r = await fetch(srv.url + p, { method, headers: { 'X-PGM': '1', 'Content-Type': 'application/json', ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    const j = await r.json();
    return { status: r.status, setCookie: sc, ...j };
  };
  const api = async (method, p, body) => {
    const r = await call(method, p, body);
    if (r.setCookie.length) { const c = r.setCookie[0].split(';')[0]; jar.cookie = c.endsWith('=') ? '' : c; }
    return r;
  };
  if (auth) {
    let r = await api('POST', '/api/login', { nama: USER, sandi: SANDI });
    if (r.status === 409) r = await api('POST', '/api/daftar', { nama: USER, sandi: SANDI });
    assert.equal(r.status, 200, 'masuk untuk pengujian');
  }
  return { srv, api, dir, jar };
}
async function seed(api) {
  const k = (await api('POST', '/api/kelas', { nama: 'XI TKJ 1' })).id;
  const m = (await api('POST', '/api/mapel', { nama: 'Matematika' })).id;
  const c1 = (await api('POST', '/api/cp', { mapel: m, nama: 'Bilangan' })).id;
  const c2 = (await api('POST', '/api/cp', { mapel: m, nama: 'Aljabar' })).id;
  const imp = await api('POST', '/api/siswa/import', { kelas: k, rows: [{ nisn: '0011', nama: 'Andi' }, { nisn: '0012', nama: 'Budi' }, { nisn: '', nama: 'Cici' }] });
  const a = (await api('POST', '/api/ajar', { kelas: k, mapel: m })).id;
  const sis = imp.state.siswa.map((s) => s.id);
  return { k, m, c1, c2, a, sis };
}

test('database baru kosong dengan pengaturan bawaan', async () => {
  const { srv, api } = await boot();
  const r = await api('GET', '/api/state');
  assert.equal(r.state.kelas.length, 0);
  assert.equal(r.state.kkm, 75);
  assert.deepEqual(r.state.bobot, { fm: 20, sm: 30, st: 20, sa: 30 });
  await srv.close();
});

test('kelas, mapel, kelas ajar tidak bisa ganda', async () => {
  const { srv, api } = await boot();
  const { k, m } = await seed(api);
  assert.equal((await api('POST', '/api/kelas', { nama: ' xi  tkj 1 ' })).status, 409);
  assert.equal((await api('POST', '/api/mapel', { nama: 'MATEMATIKA' })).status, 409);
  assert.equal((await api('POST', '/api/ajar', { kelas: k, mapel: m })).status, 409);
  assert.equal((await api('POST', '/api/kelas', { nama: '   ' })).status, 400);
  const st = (await api('GET', '/api/state')).state;
  assert.equal(st.kelas.length, 1); assert.equal(st.mapel.length, 1); assert.equal(st.ajar.length, 1);
  await srv.close();
});

test('impor siswa: dua kali impor tidak menggandakan, NISN unik, nama kembar tanpa NISN dilewati', async () => {
  const { srv, api } = await boot();
  const rows = [{ nisn: '001', nama: 'Andi', kelas: 'X A' }, { nisn: '002', nama: 'Budi', kelas: 'X A' }, { nisn: '', nama: 'Cici', kelas: 'X B' }];
  const r1 = await api('POST', '/api/siswa/import', { rows });
  assert.equal(r1.ditambah, 3); assert.deepEqual(r1.kelasBaru.sort(), ['X A', 'X B']);
  const r2 = await api('POST', '/api/siswa/import', { rows });
  assert.equal(r2.ditambah, 0); assert.equal(r2.dilewati.length, 3);
  assert.equal(r2.state.siswa.length, 3); assert.equal(r2.state.kelas.length, 2);
  const r3 = await api('POST', '/api/siswa/import', { rows: [{ nisn: '001', nama: 'Orang Lain', kelas: 'X B' }, { nisn: '', nama: 'ANDI', kelas: 'x a' }, { nisn: '003', nama: 'Andi', kelas: 'X A' }] });
  assert.equal(r3.ditambah, 1, 'hanya Andi dengan NISN berbeda yang masuk');
  assert.match(r3.dilewati[0].alasan, /NISN 001/);
  assert.equal(r3.state.siswa.length, 4);
  const r4 = await api('POST', '/api/siswa/import', { rows: [{ nisn: '9', nama: 'Dobel', kelas: 'X A' }, { nisn: '9', nama: 'Dobel', kelas: 'X A' }] });
  assert.equal(r4.ditambah, 1, 'baris kembar dalam satu file hanya masuk sekali');
  const r5 = await api('POST', '/api/siswa/import', { rows: [{ nama: 'Tanpa Kelas' }] });
  assert.equal(r5.ditambah, 0);
  await srv.close();
});

test('penilaian: validasi ketat dan atomik', async () => {
  const { srv, api } = await boot();
  const { k, m, c1, a, sis } = await seed(api);
  const base = { aj: a, tgl: '2026-08-01', jenis: 'fm', cps: [c1] };
  for (const bad of [101, -1, 'abc', true, {}]) {
    const r = await api('POST', '/api/penilaian', { ...base, nilai: { [sis[0]]: bad } });
    assert.equal(r.status, 400, 'nilai ' + JSON.stringify(bad));
  }
  assert.equal((await api('POST', '/api/penilaian', { ...base, tgl: '2026-02-30', nilai: { [sis[0]]: 80 } })).status, 400);
  assert.equal((await api('POST', '/api/penilaian', { ...base, jenis: 'xx', nilai: { [sis[0]]: 80 } })).status, 400);
  assert.equal((await api('POST', '/api/penilaian', { ...base, nilai: {} })).status, 400);
  assert.equal((await api('POST', '/api/penilaian', { ...base, nilai: { nobody: 80 } })).status, 400);
  const k2 = (await api('POST', '/api/kelas', { nama: 'Lain' })).id;
  const asing = (await api('POST', '/api/siswa/import', { kelas: k2, rows: [{ nama: 'Asing' }] })).state.siswa.find((s) => s.nama === 'Asing').id;
  assert.equal((await api('POST', '/api/penilaian', { ...base, nilai: { [asing]: 80 } })).status, 400, 'siswa kelas lain');
  const m2 = (await api('POST', '/api/mapel', { nama: 'Fisika' })).id;
  const cAsing = (await api('POST', '/api/cp', { mapel: m2, nama: 'Gerak' })).id;
  assert.equal((await api('POST', '/api/penilaian', { ...base, cps: [cAsing], nilai: { [sis[0]]: 80 } })).status, 400, 'TP mapel lain');
  // satu nilai salah di antara nilai benar -> tidak ada yang tersimpan
  const mix = await api('POST', '/api/penilaian', { ...base, nilai: { [sis[0]]: 90, [sis[1]]: 120 } });
  assert.equal(mix.status, 400);
  assert.equal((await api('GET', '/api/state')).state.log.length, 0, 'tidak ada data parsial');
  const ok = await api('POST', '/api/penilaian', { ...base, nilai: { [sis[0]]: '85,5', [sis[1]]: 70, [sis[2]]: '' } });
  assert.equal(ok.status, 200);
  const l = ok.state.log[0];
  assert.equal(l.nilai[sis[0]], '85.5'); assert.equal(Object.keys(l.nilai).length, 2); assert.deepEqual(l.cps, [c1]);
  await srv.close();
});

test('penilaian: kirim ulang (klik ganda) dengan uid sama tidak menggandakan, edit dan hapus bekerja', async () => {
  const { srv, api } = await boot();
  const { a, c1, c2, sis } = await seed(api);
  const body = { uid: 'form-1', aj: a, tgl: '2026-08-01', jenis: 'fm', cps: [c1], nilai: { [sis[0]]: 80 } };
  const rs = await Promise.all(Array.from({ length: 25 }, () => api('POST', '/api/penilaian', body)));
  assert.ok(rs.every((r) => r.status === 200));
  const st = (await api('GET', '/api/state')).state;
  assert.equal(st.log.length, 1);
  assert.equal(rs.filter((r) => !r.duplikat).length, 1);
  const id = st.log[0].id;
  const ed = await api('PUT', '/api/penilaian/' + id, { tgl: '2026-08-02', jenis: 'sm', cps: [c1, c2], nilai: { [sis[0]]: 95, [sis[1]]: 60 } });
  assert.equal(ed.status, 200);
  assert.equal(ed.state.log.length, 1);
  assert.deepEqual(ed.state.log[0], { id, aj: a, tgl: '2026-08-02', jenis: 'sm', cps: [c1, c2], nilai: { [sis[0]]: '95', [sis[1]]: '60' } });
  assert.equal((await api('PUT', '/api/penilaian/' + id, { tgl: '2026-08-02', jenis: 'sm', cps: [], nilai: { [sis[0]]: 999 } })).status, 400);
  assert.equal((await api('GET', '/api/state')).state.log[0].nilai[sis[0]], '95', 'edit gagal tidak mengubah data');
  assert.equal((await api('DELETE', '/api/penilaian/' + id)).state.log.length, 0);
  assert.equal((await api('DELETE', '/api/penilaian/' + id)).status, 404);
  await srv.close();
});

test('absensi: satu catatan per siswa per hari (upsert), validasi, hapus per tanggal', async () => {
  const { srv, api } = await boot();
  const { a, sis } = await seed(api);
  const tgl = '2026-08-03';
  await api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[0]]: 'H', [sis[1]]: 'H', [sis[2]]: 'H' } });
  await Promise.all(Array.from({ length: 40 }, (_, i) => api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[1]]: i % 2 ? 'S' : 'I' } })));
  await api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[1]]: 'A' } });
  let st = (await api('GET', '/api/state')).state;
  assert.equal(st.absen.length, 1);
  assert.deepEqual(st.absen[0].status, { [sis[0]]: 'H', [sis[1]]: 'A', [sis[2]]: 'H' });
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[0]]: 'X' } })).status, 400);
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl: '2026-13-01', status: { [sis[0]]: 'H' } })).status, 400);
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl, status: { orang: 'H' } })).status, 400);
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl, status: {} })).status, 400);
  const del = await api('DELETE', `/api/absensi?aj=${a}&tgl=${tgl}`);
  assert.equal(del.state.absen.length, 0);
  await srv.close();
});

test('hapus kelas/mapel/siswa/TP menghapus data turunannya, tanpa sisa yatim', async () => {
  const { srv, api, dir } = await boot();
  const { k, m, a, c1, sis } = await seed(api);
  await api('POST', '/api/penilaian', { aj: a, tgl: '2026-08-01', jenis: 'fm', cps: [c1], nilai: { [sis[0]]: 80, [sis[1]]: 70 } });
  await api('PUT', '/api/absensi', { aj: a, tgl: '2026-08-01', status: { [sis[0]]: 'H', [sis[1]]: 'S' } });
  let st = (await api('DELETE', '/api/siswa/' + sis[1])).state;
  assert.deepEqual(Object.keys(st.log[0].nilai), [sis[0]]);
  assert.deepEqual(Object.keys(st.absen[0].status), [sis[0]]);
  st = (await api('DELETE', '/api/cp/' + c1)).state;
  assert.deepEqual(st.log[0].cps, []);
  st = (await api('DELETE', '/api/kelas/' + k)).state;
  assert.equal(st.siswa.length, 0); assert.equal(st.ajar.length, 0); assert.equal(st.log.length, 0); assert.equal(st.absen.length, 0);
  assert.equal(st.mapel.length, 1);
  await srv.close();
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'penilaian.db'));
  for (const t of ['penilaian', 'penilaian_cp', 'nilai', 'absensi', 'siswa', 'ajar']) assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.close();
});

test('ubah siswa dan tanda sudah masuk e-rapor ikut reset saat data berubah', async () => {
  const { srv, api } = await boot();
  const { a, c1, sis } = await seed(api);
  assert.equal((await api('PUT', '/api/siswa/' + sis[0], { nama: 'Andi Baru', nisn: '0011' })).status, 200, 'mengubah nama dengan NISN sendiri boleh');
  assert.equal((await api('PUT', '/api/siswa/' + sis[1], { nama: 'Budi X', nisn: '0011' })).status, 409, 'NISN sudah dipakai');
  assert.equal((await api('PUT', '/api/siswa/' + sis[2], { nama: 'andi baru', nisn: '' })).status, 409, 'nama sama dengan siswa lain di kelas yang sama');
  assert.equal((await api('PUT', '/api/siswa/' + sis[2], { nama: 'Cici Baru', nisn: '' })).status, 200);
  await api('PUT', '/api/ajar/' + a, { done: true });
  assert.equal((await api('GET', '/api/state')).state.ajar[0].done, true);
  const r = await api('POST', '/api/penilaian', { aj: a, tgl: '2026-08-01', jenis: 'fm', cps: [c1], nilai: { [sis[0]]: 80 } });
  assert.equal(r.state.ajar[0].done, false);
  await srv.close();
});

test('pengaturan divalidasi', async () => {
  const { srv, api } = await boot();
  const ok = await api('PUT', '/api/pengaturan', { tahun: '2026/2027', semester: 'Ganjil', kkm: 70, bobot: { fm: 25, sm: 25, st: 25, sa: 25 } });
  assert.equal(ok.state.kkm, 70);
  assert.equal((await api('PUT', '/api/pengaturan', { tahun: 'x', semester: 'y', kkm: 101, bobot: { fm: 1, sm: 1, st: 1, sa: 1 } })).status, 400);
  assert.equal((await api('PUT', '/api/pengaturan', { tahun: 'x', semester: 'y', kkm: 70, bobot: { fm: -1, sm: 1, st: 1, sa: 1 } })).status, 400);
  assert.equal((await api('GET', '/api/state')).state.kkm, 70);
  await srv.close();
});

test('data contoh, lalu cadangan -> pulihkan ke database lain menghasilkan data identik', async () => {
  const a = await boot();
  assert.equal((await a.api('POST', '/api/demo')).status, 200);
  assert.equal((await a.api('POST', '/api/demo')).status, 409, 'tidak boleh dimuat dua kali');
  const st = (await a.api('GET', '/api/state')).state;
  assert.equal(st.log.length, 5); assert.equal(st.absen.length, 5);
  const b = await boot();
  const r = await b.api('POST', '/api/restore', { state: JSON.parse(JSON.stringify(st)) });
  assert.equal(r.status, 200); assert.deepEqual(r.peringatan, []);
  assert.deepEqual(r.ringkasan, { kelas: 2, mapel: 2, cp: 3, siswa: 9, ajar: 3, penilaian: 5, absensi: 30 });
  assert.deepEqual(r.state, st);
  assert.ok(fs.existsSync(r.cadangan), 'cadangan otomatis sebelum pemulihan dibuat');
  await a.srv.close(); await b.srv.close();
});

test('pemulihan dari format lama (cp tunggal, data ganda) tidak gagal dan tidak kehilangan nilai', async () => {
  const { srv, api } = await boot();
  await api('POST', '/api/demo');
  const legacy = {
    kkm: 75, tahun: '2025/2026', semester: 'Genap', bobot: { fm: 20, sm: 30, st: 20, sa: 30 },
    kelas: [{ id: 'k1', nama: 'XI A' }, { id: 'k9', nama: 'xi a' }],
    mapel: [{ id: 'm1', nama: 'IPA', cp: [{ id: 'c1', nama: 'Gaya', ok: 'baik', kurang: 'kurang' }] }],
    siswa: [{ id: 's1', nama: 'Ani', nisn: '111', kelas: 'k1' }, { id: 's2', nama: 'Ani', nisn: '111', kelas: 'k9' }, { id: 's3', nama: 'Boni', nisn: '', kelas: 'k1' }],
    ajar: [{ id: 'a1', kelas: 'k1', mapel: 'm1', done: false }, { id: 'a2', kelas: 'k9', mapel: 'm1', done: false }],
    log: [
      { id: 'l1', aj: 'a1', tgl: '2026-01-05', jenis: 'fm', cp: 'c1', nilai: { s1: '80', s3: '70' } },
      { id: 'l2', aj: 'a2', tgl: '2026-01-06', jenis: 'sm', cp: '', nilai: { s2: '90', s3: 'abc' } },
    ],
  };
  const r = await api('POST', '/api/restore', { state: legacy });
  assert.equal(r.status, 200);
  assert.ok(r.peringatan.length >= 2);
  assert.equal(r.state.kelas.length, 1); assert.equal(r.state.siswa.length, 2); assert.equal(r.state.ajar.length, 1);
  assert.equal(r.state.log.length, 2);
  assert.deepEqual(r.state.log[0].cps.length, 1);
  const ani = r.state.siswa.find((s) => s.nama === 'Ani').id;
  assert.equal(r.state.log[1].nilai[ani], '90', 'nilai siswa ganda tergabung ke satu siswa');
  assert.equal(r.state.tahun, '2025/2026');
  // data yang rusak total: ditolak dan data lama utuh
  const before = (await api('GET', '/api/state')).state;
  assert.equal((await api('POST', '/api/restore', { state: { foo: 1 } })).status, 400);
  assert.deepEqual((await api('GET', '/api/state')).state, before);
  await srv.close();
});

test('data tetap ada setelah aplikasi dimatikan paksa (SIGKILL) tepat setelah menyimpan', async () => {
  const dir = tmp();
  const script = `
    const {start}=require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    (async()=>{
      const srv=await start({dataDir:${JSON.stringify(dir)},port:0});
      let ck='';
      const call=async(m,p,b)=>{const r=await fetch(srv.url+p,{method:m,headers:{'X-PGM':'1','Content-Type':'application/json',...(ck?{Cookie:ck}:{})},body:JSON.stringify(b)});const sc=r.headers.get('set-cookie');if(sc)ck=sc.split(';')[0];return r.json()};
      await call('POST','/api/daftar',{nama:'guru',sandi:'Sandi-Uji-123'});
      const k=(await call('POST','/api/kelas',{nama:'Kelas Kill'})).id;
      const mm=(await call('POST','/api/mapel',{nama:'Mapel Kill'})).id;
      const imp=await call('POST','/api/siswa/import',{kelas:k,rows:[{nisn:'1',nama:'A'},{nisn:'2',nama:'B'}]});
      const a=(await call('POST','/api/ajar',{kelas:k,mapel:mm})).id;
      const sid=imp.state.siswa[0].id;
      await call('POST','/api/penilaian',{aj:a,tgl:'2026-08-01',jenis:'fm',cps:[],nilai:{[sid]:88}});
      await call('PUT','/api/absensi',{aj:a,tgl:'2026-08-01',status:{[sid]:'S'}});
      console.log('SELESAI');
      process.kill(process.pid,'SIGKILL');
    })();`;
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', script]);
    let o = ''; p.stdout.on('data', (d) => { o += d; }); p.on('close', () => resolve(o));
  });
  assert.match(out, /SELESAI/);
  const { srv, api } = await boot(dir);
  const st = (await api('GET', '/api/state')).state;
  assert.equal(st.kelas[0].nama, 'Kelas Kill'); assert.equal(st.siswa.length, 2);
  assert.equal(Object.values(st.log[0].nilai)[0], '88'); assert.equal(Object.values(st.absen[0].status)[0], 'S');
  await srv.close();
});

test('database rusak dipulihkan otomatis dari cadangan terbaru', async () => {
  const dir = tmp();
  let { srv, api } = await boot(dir);
  await seed(api);
  const before = (await api('GET', '/api/state')).state;
  assert.equal((await api('POST', '/api/backup')).status, 200);
  await srv.close();
  fs.writeFileSync(path.join(dir, 'penilaian.db'), Buffer.from('ini bukan database sqlite '.repeat(200)));
  for (const e of ['-wal', '-shm']) try { fs.unlinkSync(path.join(dir, 'penilaian.db' + e)); } catch { /* tidak ada */ }
  ({ srv, api } = await boot(dir));
  const info = await api('GET', '/api/info');
  assert.match(info.peringatan, /dipulihkan dari cadangan/);
  assert.deepEqual((await api('GET', '/api/state')).state, before);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.rusak-')), 'berkas rusak disimpan, tidak dihapus');
  await srv.close();
});

test('hapus semua data wajib konfirmasi dan membuat cadangan lebih dulu', async () => {
  const { srv, api } = await boot();
  await seed(api);
  assert.equal((await api('POST', '/api/reset', {})).status, 400);
  assert.equal((await api('POST', '/api/reset', { konfirmasi: 'hapus' })).status, 400);
  const r = await api('POST', '/api/reset', { konfirmasi: 'HAPUS' });
  assert.equal(r.state.kelas.length, 0); assert.equal(r.state.siswa.length, 0);
  assert.ok(fs.existsSync(r.cadangan));
  await srv.close();
});

test('keamanan: host asing, origin asing, tanpa header, dan path traversal ditolak', async () => {
  const { srv } = await boot(tmp(), { auth: false });
  const raw = (opts) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: srv.port, ...opts }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    r.on('error', reject); r.end(opts.body);
  });
  assert.equal((await raw({ path: '/api/state', headers: { Host: 'evil.com' } })).status, 403);
  assert.equal((await raw({ path: '/api/state', headers: { Origin: 'http://evil.com' } })).status, 403);
  assert.equal((await raw({ method: 'POST', path: '/api/kelas', headers: { 'Content-Type': 'application/json' }, body: '{"nama":"X"}' })).status, 403);
  assert.equal((await raw({ path: '/../package.json' })).status, 404);
  assert.equal((await raw({ path: '/%2e%2e/package.json' })).status, 404);
  assert.equal((await raw({ method: 'POST', path: '/api/kelas', headers: { 'X-PGM': '1' }, body: '{rusak' })).status, 401, 'tanpa sesi ditolak sebelum isi dibaca');
  await srv.close();
});

/* ---------- login, sesi, logo ---------- */
const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('login: semua data wajib punya sesi; hanya rute publik yang terbuka', async () => {
  const { srv, api } = await boot(tmp(), { auth: false });
  const pub = await api('GET', '/api/publik');
  assert.equal(pub.terdaftar, false); assert.equal(pub.masuk, false);
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/info'], ['POST', '/api/backup'], ['POST', '/api/kelas'], ['DELETE', '/api/kelas/x'], ['PUT', '/api/tampilan'], ['POST', '/api/reset'], ['POST', '/api/restore'], ['POST', '/api/demo']]) {
    const r = await api(m, p, m === 'GET' || m === 'DELETE' ? undefined : {});
    assert.equal(r.status, 401, `${m} ${p} tanpa sesi`); assert.equal(r.perluLogin, true);
  }
  assert.equal((await api('GET', '/api/ping')).status, 200);
  await srv.close();
});

test('daftar: akun pertama dibuat sekali, sandi divalidasi, kode pemulihan diberikan', async () => {
  const { srv, api } = await boot(tmp(), { auth: false });
  assert.equal((await api('POST', '/api/daftar', { nama: 'ab', sandi: 'Sandi-Uji-123' })).status, 400);
  assert.equal((await api('POST', '/api/daftar', { nama: '<script>', sandi: 'Sandi-Uji-123' })).status, 400);
  assert.equal((await api('POST', '/api/daftar', { nama: 'guru', sandi: 'pendek' })).status, 400);
  assert.equal((await api('POST', '/api/daftar', { nama: 'guru', sandi: 'GURU' })).status, 400);
  assert.equal((await api('GET', '/api/state')).status, 401, 'pendaftaran gagal tidak membuka sesi');
  const r = await api('POST', '/api/daftar', { nama: 'Pak Usman', sandi: SANDI });
  assert.equal(r.status, 200); assert.match(r.kodePemulihan, /^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
  assert.equal((await api('GET', '/api/state')).status, 200, 'setelah daftar langsung masuk');
  assert.equal((await api('POST', '/api/daftar', { nama: 'penyusup', sandi: 'Sandi-Lain-123' })).status, 409, 'akun kedua ditolak');
  const pub = await api('GET', '/api/publik');
  assert.equal(pub.terdaftar, true); assert.equal(pub.masuk, true); assert.equal(pub.nama, 'Pak Usman');
  assert.ok(!JSON.stringify((await api('GET', '/api/state')).state).match(/auth_|scrypt|salt|hash/i), 'data akun tidak bocor lewat state');
  await srv.close();
});

test('login: sandi salah ditolak, benar diterima, keluar mencabut sesi', async () => {
  const dir = tmp();
  let { srv, api } = await boot(dir);
  await srv.close();
  ({ srv, api } = await boot(dir, { auth: false }));
  assert.equal((await api('GET', '/api/publik')).terdaftar, true);
  assert.equal((await api('GET', '/api/state')).status, 401, 'setelah restart wajib masuk lagi');
  assert.equal((await api('POST', '/api/login', { nama: USER, sandi: 'salah-salah' })).status, 401);
  assert.equal((await api('POST', '/api/login', { nama: 'orang', sandi: SANDI })).status, 401);
  assert.equal((await api('POST', '/api/login', { nama: ' GURU ', sandi: SANDI })).status, 200, 'nama pengguna tidak peka huruf besar');
  assert.equal((await api('GET', '/api/state')).status, 200);
  assert.equal((await api('POST', '/api/logout', {})).status, 200);
  assert.equal((await api('GET', '/api/state')).status, 401);
  await srv.close();
});

test('login: cookie sesi HttpOnly + SameSite=Strict, dan token palsu ditolak', async () => {
  const { srv, api, jar } = await boot(tmp(), { auth: false });
  const r = await api('POST', '/api/daftar', { nama: USER, sandi: SANDI });
  assert.match(r.setCookie[0], /HttpOnly/); assert.match(r.setCookie[0], /SameSite=Strict/);
  const asli = jar.cookie;
  jar.cookie = asli.replace(/=.*/, '=' + 'a'.repeat(64));
  assert.equal((await api('GET', '/api/state')).status, 401);
  jar.cookie = asli;
  assert.equal((await api('GET', '/api/state')).status, 200);
  await srv.close();
});

test('login: lima kali gagal mengunci sementara, bahkan untuk sandi yang benar', async () => {
  const { srv, api } = await boot(tmp(), { auth: false });
  await api('POST', '/api/daftar', { nama: USER, sandi: SANDI });
  await api('POST', '/api/logout', {});
  for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/api/login', { nama: USER, sandi: 'salah-' + i })).status, 401);
  const r = await api('POST', '/api/login', { nama: USER, sandi: SANDI });
  assert.equal(r.status, 429); assert.match(r.error, /Coba lagi dalam/);
  await srv.close();
});

test('kode pemulihan: mengganti sandi, kode lama hangus, sesi lama dicabut', async () => {
  const a = await boot(tmp(), { auth: false });
  const kode = (await a.api('POST', '/api/daftar', { nama: USER, sandi: SANDI })).kodePemulihan;
  const lama = a.jar.cookie;
  a.jar.cookie = '';
  assert.equal((await a.api('POST', '/api/pulihkan', { kode: 'AAAA-BBBB-CCCC-DDDD', sandiBaru: 'Sandi-Baru-456' })).status, 401);
  assert.equal((await a.api('POST', '/api/pulihkan', { kode, sandiBaru: 'pendek' })).status, 400);
  const r = await a.api('POST', '/api/pulihkan', { kode: kode.toLowerCase().replace(/-/g, ' '), sandiBaru: 'Sandi-Baru-456' });
  assert.equal(r.status, 200); assert.notEqual(r.kodePemulihan, kode);
  assert.equal((await a.api('GET', '/api/state')).status, 200, 'setelah pulih langsung masuk');
  a.jar.cookie = lama;
  assert.equal((await a.api('GET', '/api/state')).status, 401, 'sesi lama dicabut');
  assert.equal((await a.api('POST', '/api/login', { nama: USER, sandi: SANDI })).status, 401, 'sandi lama tidak berlaku');
  assert.equal((await a.api('POST', '/api/login', { nama: USER, sandi: 'Sandi-Baru-456' })).status, 200);
  assert.equal((await a.api('POST', '/api/pulihkan', { kode, sandiBaru: 'Sandi-Lagi-789' })).status, 401, 'kode lama hangus');
  await a.srv.close();
});

test('ganti sandi dan kode baru wajib memakai sandi saat ini', async () => {
  const { srv, api, jar } = await boot();
  assert.equal((await api('PUT', '/api/akun/sandi', { lama: 'salah-salah', baru: 'Sandi-Baru-456' })).status, 401);
  assert.equal((await api('PUT', '/api/akun/sandi', { lama: SANDI, baru: 'pendek' })).status, 400);
  const sesiIni = jar.cookie;
  // sesi kedua (misalnya jendela lain) ikut dicabut saat sandi diganti, sesi yang mengganti tetap hidup
  jar.cookie = ''; await api('POST', '/api/login', { nama: USER, sandi: SANDI }); const sesiLain = jar.cookie;
  jar.cookie = sesiIni;
  assert.equal((await api('PUT', '/api/akun/sandi', { lama: SANDI, baru: 'Sandi-Baru-456' })).status, 200);
  assert.equal((await api('GET', '/api/state')).status, 200);
  jar.cookie = sesiLain; assert.equal((await api('GET', '/api/state')).status, 401);
  jar.cookie = sesiIni;
  assert.equal((await api('POST', '/api/akun/kode-baru', { sandi: SANDI })).status, 401, 'sandi lama tidak berlaku');
  const k = await api('POST', '/api/akun/kode-baru', { sandi: 'Sandi-Baru-456' });
  assert.equal(k.status, 200); assert.match(k.kodePemulihan, /^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
  await srv.close();
});

test('logo dan nama sekolah: tersimpan, tampil di halaman login, divalidasi, bertahan setelah hapus semua data', async () => {
  const { srv, api, jar } = await boot();
  assert.equal((await api('PUT', '/api/tampilan', { sekolah: 'SMKN 5 Konawe Selatan', logo: PNG1 })).status, 200);
  assert.equal((await api('PUT', '/api/tampilan', { logo: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' })).status, 400, 'SVG ditolak');
  assert.equal((await api('PUT', '/api/tampilan', { logo: 'data:image/png;base64,' + Buffer.from('bukan gambar').toString('base64') })).status, 400, 'isi bukan PNG ditolak');
  assert.equal((await api('PUT', '/api/tampilan', { logo: 'javascript:alert(1)' })).status, 400);
  const besar = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2 * 1024 * 1024)]).toString('base64');
  assert.equal((await api('PUT', '/api/tampilan', { logo: besar })).status, 400, 'terlalu besar');
  assert.equal((await api('PUT', '/api/tampilan', { sekolah: 'x'.repeat(81) })).status, 400);
  // logo tampil di halaman login (sebelum masuk), data sensitif tidak
  const sesi = jar.cookie; jar.cookie = '';
  const pub = await api('GET', '/api/publik');
  assert.equal(pub.masuk, false); assert.equal(pub.logo, PNG1); assert.equal(pub.sekolah, 'SMKN 5 Konawe Selatan');
  assert.equal(pub.nama, '', 'nama pengguna tidak dibocorkan sebelum masuk');
  jar.cookie = sesi;
  await api('POST', '/api/reset', { konfirmasi: 'HAPUS' });
  assert.equal((await api('GET', '/api/publik')).logo, PNG1, 'hapus semua data tidak menghapus logo atau akun');
  assert.equal((await api('PUT', '/api/tampilan', { logo: null })).logo, '');
  assert.equal((await api('GET', '/api/publik')).logo, '');
  assert.equal((await api('GET', '/api/publik')).sekolah, 'SMKN 5 Konawe Selatan', 'menghapus logo tidak mengubah nama sekolah');
  await srv.close();
});

test('nama guru: tersimpan, hanya tampil setelah masuk, divalidasi', async () => {
  const { srv, api, jar } = await boot();
  const r = await api('PUT', '/api/tampilan', { guru: '  Usman,   S.Kom. ' });
  assert.equal(r.guru, 'Usman, S.Kom.');
  assert.equal((await api('PUT', '/api/tampilan', { guru: 'x'.repeat(81) })).status, 400);
  assert.equal((await api('PUT', '/api/tampilan', { guru: 5 })).status, 400);
  assert.equal((await api('GET', '/api/publik')).guru, 'Usman, S.Kom.');
  const sesi = jar.cookie; jar.cookie = '';
  assert.equal((await api('GET', '/api/publik')).guru, '', 'nama guru tidak tampil sebelum masuk');
  jar.cookie = sesi;
  await srv.close();
});

test('absensi: status Bolos (B) diterima, tersimpan, dan ikut cadangan-pemulihan', async () => {
  const { srv, api } = await boot();
  const { a, sis } = await seed(api);
  const tgl = '2026-08-04';
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[0]]: 'H', [sis[1]]: 'B', [sis[2]]: 'A' } })).status, 200);
  let st = (await api('GET', '/api/state')).state;
  assert.deepEqual(st.absen[0].status, { [sis[0]]: 'H', [sis[1]]: 'B', [sis[2]]: 'A' });
  assert.equal((await api('PUT', '/api/absensi', { aj: a, tgl, status: { [sis[0]]: 'b' } })).status, 400, 'huruf kecil ditolak');
  const r = await api('POST', '/api/restore', { state: st });
  assert.equal(r.status, 200);
  st = (await api('GET', '/api/state')).state;
  assert.equal(Object.values(st.absen[0].status).filter((v) => v === 'B').length, 1, 'status B bertahan setelah pemulihan');
  await srv.close();
});

test('kehadiran manual dan poin pengurangan: tersimpan, divalidasi, ikut pemulihan', async () => {
  const { srv, api } = await boot();
  const { a, sis } = await seed(api);
  let st = (await api('GET', '/api/state')).state;
  assert.deepEqual(st.poin, { H: 0, S: 0, I: 1, A: 5, B: 5 }, 'poin bawaan');
  assert.deepEqual(st.absenM, []);
  const r = await api('PUT', '/api/absen-manual', { aj: a, rows: [{ siswa: sis[0], H: 40, S: 2, I: 3, A: 1, B: 0 }, { siswa: sis[1], H: '38', S: '', I: 0, A: 0, B: 2 }] });
  assert.equal(r.status, 200);
  st = (await api('GET', '/api/state')).state;
  assert.deepEqual(st.absenM.find((x) => x.siswa === sis[0]), { aj: a, siswa: sis[0], H: 40, S: 2, I: 3, A: 1, B: 0 });
  assert.equal(st.absenM.find((x) => x.siswa === sis[1]).H, 38, 'teks angka diterima');
  assert.equal((await api('PUT', '/api/absen-manual', { aj: a, rows: [{ siswa: sis[0], H: -1 }] })).status, 400, 'negatif ditolak');
  assert.equal((await api('PUT', '/api/absen-manual', { aj: a, rows: [{ siswa: sis[0], H: 1.5 }] })).status, 400, 'pecahan ditolak');
  assert.equal((await api('PUT', '/api/absen-manual', { aj: a, rows: [{ siswa: 'bukan-siswa', H: 1 }] })).status, 400, 'siswa asing ditolak');
  // semua nol menghapus baris
  await api('PUT', '/api/absen-manual', { aj: a, rows: [{ siswa: sis[1], H: 0, S: 0, I: 0, A: 0, B: 0 }] });
  st = (await api('GET', '/api/state')).state;
  assert.equal(st.absenM.some((x) => x.siswa === sis[1]), false);
  // poin pengurangan
  const pg = (poin) => api('PUT', '/api/pengaturan', { tahun: st.tahun, semester: st.semester, kkm: st.kkm, bobot: st.bobot, poin });
  assert.equal((await pg({ H: 0, S: 0, I: 2, A: 3, B: 4 })).status, 200);
  assert.equal((await pg({ H: 0, S: 0, I: -1, A: 3, B: 4 })).status, 400, 'poin negatif ditolak');
  st = (await api('GET', '/api/state')).state;
  assert.deepEqual(st.poin, { H: 0, S: 0, I: 2, A: 3, B: 4 });
  // pemulihan membawa serta rekap manual dan poin
  assert.equal((await api('POST', '/api/restore', { state: st })).status, 200);
  const st2 = (await api('GET', '/api/state')).state;
  assert.deepEqual(st2.poin, st.poin);
  assert.equal(st2.absenM.length, 1);
  assert.equal(st2.absenM[0].H, 40);
  await srv.close();
});

test('wali kelas: ketidakhadiran, catatan, dan kenaikan kelas menjaga riwayat', async () => {
  const { srv, api } = await boot();
  const { k, sis } = await seed(api);
  const k2 = (await api('POST', '/api/kelas', { nama: 'XII TKJ 1' })).id;
  assert.equal((await api('PUT', '/api/wali', { ta: 2026, kelas: k })).state.wali[0].kelas, k);
  assert.equal((await api('PUT', '/api/wali', { ta: 2026, kelas: 'tidak-ada' })).status, 404);
  await api('PUT', '/api/wali-rekap', { ta: 2026, smt: 1, rows: [{ siswa: sis[0], S: 2, I: 1, A: 0, P: 2, B: 1, catatan: 'Rajin' }, { siswa: sis[1], S: '', I: '', A: 3 }] });
  assert.equal((await api('PUT', '/api/wali-rekap', { ta: 2026, smt: 3, rows: [] })).status, 400);
  assert.equal((await api('PUT', '/api/wali-rekap', { ta: 2026, smt: 1, rows: [{ siswa: sis[0], S: -1 }] })).status, 400);
  // mengubah satu kolom tidak menghapus kolom lain; mengosongkan semuanya menghapus baris
  let st = (await api('PUT', '/api/wali-rekap', { ta: 2026, smt: 1, rows: [{ siswa: sis[0], A: 4 }, { siswa: sis[1], A: 0 }] })).state;
  assert.deepEqual(st.wrekap.map((r) => [r.siswa, r.S, r.I, r.A, r.P, r.B, r.catatan]), [[sis[0], 2, 1, 4, 2, 1, 'Rajin']]);
  // kenaikan: dua siswa naik, satu lulus, satu tinggal
  st = (await api('POST', '/api/kenaikan', { ta: 2026, items: [{ siswa: sis[0], aksi: 'naik', kelas: k2 }, { siswa: sis[1], aksi: 'lulus' }, { siswa: sis[2], aksi: 'tinggal' }] })).state;
  const kelasOf = (id) => st.siswa.find((x) => x.id === id).kelas;
  assert.equal(kelasOf(sis[0]), k2);
  assert.equal(kelasOf(sis[2]), k);
  assert.equal(st.kelas.find((x) => x.id === kelasOf(sis[1])).nama, 'Lulus');
  assert.deepEqual(st.riwayat.filter((r) => r.siswa === sis[0]), [{ siswa: sis[0], ta: 2026, kelas: k }]);
  assert.equal((await api('POST', '/api/kenaikan', { ta: 2026, items: [{ siswa: sis[0], aksi: 'naik', kelas: k }] })).status, 409, 'tidak boleh diproses dua kali');
  // cadangan dan pemulihan membawa semua data wali kelas
  const r = await api('POST', '/api/restore', { state: JSON.parse(JSON.stringify(st)) });
  assert.equal(r.status, 200);
  const st2 = (await api('GET', '/api/state')).state;
  assert.equal(st2.wali.length, 1);
  assert.equal(st2.riwayat.length, 2);
  assert.equal(st2.wrekap.length, 1);
  // pembatalan mengembalikan siswa ke kelas lama
  const sid = st2.riwayat[0].siswa;
  const undo = await api('DELETE', `/api/kenaikan?siswa=${sid}&ta=2026`);
  assert.equal(undo.state.siswa.find((x) => x.id === sid).kelas, st2.riwayat[0].kelas);
  assert.equal(undo.state.riwayat.length, 1);
  await srv.close();
});

test('tema tampilan: tersimpan di database, bertahan setelah aplikasi dibuka ulang di port lain, divalidasi', async () => {
  const dir = tmp();
  const a = await boot(dir);
  // Belum pernah memilih: mode kosong (mengikuti sistem), model warna bawaan.
  let p = await a.api('GET', '/api/publik');
  assert.equal(p.tema, ''); assert.equal(p.pal, 'klasik');
  const r = await a.api('PUT', '/api/tampilan', { tema: 'dark', pal: 'aurora' });
  assert.equal(r.status, 200); assert.equal(r.tema, 'dark'); assert.equal(r.pal, 'aurora');
  // Validasi: nilai asing ditolak dan tidak mengubah pilihan yang tersimpan.
  assert.equal((await a.api('PUT', '/api/tampilan', { tema: 'ungu' })).status, 400);
  assert.equal((await a.api('PUT', '/api/tampilan', { pal: 'tidak-ada' })).status, 400);
  assert.equal((await a.api('PUT', '/api/tampilan', { pal: 5 })).status, 400);
  assert.equal((await a.api('GET', '/api/publik')).pal, 'aurora');
  // Perlu login untuk mengubah.
  const sesi = a.jar.cookie; a.jar.cookie = '';
  assert.equal((await a.api('PUT', '/api/tampilan', { tema: 'light' })).status, 401);
  a.jar.cookie = sesi;
  await a.srv.close();

  // "Keluar lalu masuk lagi": server baru, port baru, folder data sama.
  const b = await boot(dir, { auth: false });
  assert.notEqual(b.srv.url, a.srv.url, 'port berbeda seperti di aplikasi desktop');
  p = await b.api('GET', '/api/publik'); // publik, sebelum login: halaman masuk pun memakai tema pilihan
  assert.equal(p.tema, 'dark'); assert.equal(p.pal, 'aurora');
  const html = await (await fetch(b.srv.url + '/')).text();
  assert.ok(html.includes('window.__TEMA={"tema":"dark","pal":"aurora"}'), 'tema tersimpan disisipkan ke halaman');
  assert.ok(!html.includes('/*TEMA_AWAL*/'), 'penanda sudah terganti');
  // Diubah kembali di Pengaturan: pilihan baru yang berlaku.
  await b.api('POST', '/api/login', { nama: USER, sandi: SANDI });
  assert.equal((await b.api('PUT', '/api/tampilan', { tema: 'light', pal: 'kertas' })).status, 200);
  const html2 = await (await fetch(b.srv.url + '/')).text();
  assert.ok(html2.includes('window.__TEMA={"tema":"light","pal":"kertas"}'));
  await b.srv.close();
});

test('mode guru/wali dan batas ketidakhadiran wali kelas: tersimpan di database dan divalidasi', async () => {
  const dir = tmp();
  const a = await boot(dir);
  let p = await a.api('GET', '/api/publik');
  assert.equal(p.mode, 'mapel'); assert.deepEqual(p.wbatas, { A: 3, I: 5, S: 5 });
  assert.equal((await a.api('PUT', '/api/tampilan', { mode: 'wali', wbatas: { A: 7 } })).status, 200);
  for (const bad of [{ mode: 'x' }, { wbatas: { A: 0 } }, { wbatas: { A: 1.5 } }, { wbatas: { A: 1000 } }, { wbatas: { Z: 2 } }, { wbatas: [] }, { wbatas: null }])
    assert.equal((await a.api('PUT', '/api/tampilan', bad)).status, 400, JSON.stringify(bad));
  await a.srv.close();
  const b = await boot(dir, { auth: false });
  p = await b.api('GET', '/api/publik');
  assert.equal(p.mode, 'wali'); assert.deepEqual(p.wbatas, { A: 7, I: 5, S: 5 });
  await b.srv.close();
});

test('KKM per mapel: bisa diatur, dikosongkan, divalidasi, dan ikut state', async () => {
  const { srv, api } = await boot();
  const { m } = await seed(api);
  let st = (await api('GET', '/api/state')).state;
  assert.equal(st.mapel.find((x) => x.id === m).kkm, null);
  let r = await api('PUT', `/api/mapel/${m}/kkm`, { kkm: 70 });
  assert.equal(r.status, 200);
  assert.equal(r.state.mapel.find((x) => x.id === m).kkm, 70);
  r = await api('PUT', `/api/mapel/${m}/kkm`, { kkm: '' });
  assert.equal(r.state.mapel.find((x) => x.id === m).kkm, null);
  r = await api('PUT', `/api/mapel/${m}/kkm`, { kkm: '72,6' });
  assert.equal(r.state.mapel.find((x) => x.id === m).kkm, 73);
  assert.equal((await api('PUT', `/api/mapel/${m}/kkm`, { kkm: 150 })).status, 400);
  assert.equal((await api('PUT', `/api/mapel/${m}/kkm`, { kkm: 'abc' })).status, 400);
  assert.equal((await api('PUT', '/api/mapel/tidak-ada/kkm', { kkm: 70 })).status, 404);
  // KKM mapel ikut tersimpan saat cadangan dipulihkan dari state
  st = (await api('GET', '/api/state')).state;
  assert.equal(st.mapel.find((x) => x.id === m).kkm, 73);
  await srv.close();
});

test('TP per tingkat kelas: TP kelas 10, 11, 12 tidak tercampur', async () => {
  const { srv, api } = await boot();
  const k10 = (await api('POST', '/api/kelas', { nama: '10 TKJ 1' })).id;
  const k11 = (await api('POST', '/api/kelas', { nama: 'XI TKJ 1' })).id;
  const m = (await api('POST', '/api/mapel', { nama: 'Bahasa Inggris' })).id;
  const t10 = (await api('POST', '/api/cp', { mapel: m, nama: 'Greeting', tingkat: 10 })).id;
  const t11 = (await api('POST', '/api/cp', { mapel: m, nama: 'Report', tingkat: 11 })).id;
  const tAll = (await api('POST', '/api/cp', { mapel: m, nama: 'Umum' })).id;
  let st = (await api('GET', '/api/state')).state;
  const byId = Object.fromEntries(st.mapel.find((x) => x.id === m).cp.map((c) => [c.id, c]));
  assert.equal(byId[t10].tingkat, 10); assert.equal(byId[t11].tingkat, 11); assert.equal(byId[tAll].tingkat, 0);
  assert.equal(byId[t10].kode, 'TP-1'); assert.equal(byId[t11].kode, 'TP-1', 'nomor TP dihitung per tingkat');
  assert.notEqual(byId[tAll].kode, byId[t10].kode, 'kode TP semua kelas tidak sama dengan TP kelas 10');
  assert.notEqual(byId[tAll].kode, byId[t11].kode, 'kode TP semua kelas tidak sama dengan TP kelas 11');
  assert.equal((await api('POST', '/api/cp', { mapel: m, nama: 'X', tingkat: 99 })).status, 400);
  assert.equal((await api('PUT', `/api/cp/${t10}`, { tingkat: 12 })).state.mapel[0].cp.find((c) => c.id === t10).tingkat, 12);
  await api('PUT', `/api/cp/${t10}`, { tingkat: 10 });
  const a10 = (await api('POST', '/api/ajar', { kelas: k10, mapel: m })).state.ajar.find((x) => x.kelas === k10).id;
  const sis = (await api('POST', '/api/siswa/import', { kelas: k10, rows: [{ nama: 'Ani' }] })).state.siswa[0].id;
  const body = { aj: a10, tgl: '2026-08-01', jenis: 'fm', nilai: { [sis]: 80 } };
  assert.equal((await api('POST', '/api/penilaian', { ...body, cps: [t10, tAll] })).status, 200, 'TP kelas 10 dan TP umum boleh');
  assert.equal((await api('POST', '/api/penilaian', { ...body, uid: 'x2', cps: [t11] })).status, 400, 'TP kelas 11 ditolak di kelas 10');
  // cadangan dipulihkan: tingkat ikut
  st = (await api('GET', '/api/state')).state;
  const r = await api('POST', '/api/restore', { state: st });
  assert.equal(r.status, 200); assert.equal(r.state.mapel.find((x) => x.nama === 'Bahasa Inggris').cp.find((c) => c.nama === 'Report').tingkat, 11);
  await srv.close();
});

test('nilai mapel wali kelas: mapel guru lain, nilai manual, centang, dan pemulihan cadangan', async () => {
  const { srv, api } = await boot();
  const k = (await api('POST', '/api/kelas', { nama: '10 TKJ 1' })).id;
  const m = (await api('POST', '/api/mapel', { nama: 'Informatika' })).id;
  const aj = (await api('POST', '/api/ajar', { kelas: k, mapel: m })).id;
  const sis = (await api('POST', '/api/siswa/import', { kelas: k, rows: [{ nama: 'Ani' }, { nama: 'Budi' }] })).state.siswa.map((x) => x.id);
  await api('POST', '/api/wali-mapel/sinkron', { ta: 2026, kelas: k });
  let st = (await api('POST', '/api/wali-mapel/sinkron', { ta: 2026, kelas: k })).state;
  assert.equal(st.wmapel.length, 1, 'sinkron dua kali tidak menggandakan mapel');
  assert.equal(st.wmapel[0].ajar, aj);
  const mtk = (await api('POST', '/api/wali-mapel', { ta: 2026, kelas: k, nama: 'Matematika', kkm: 70 })).id;
  assert.equal((await api('POST', '/api/wali-mapel', { ta: 2026, kelas: k, nama: 'matematika' })).status, 409, 'nama ganda ditolak');
  assert.equal((await api('DELETE', `/api/wali-mapel/${st.wmapel[0].id}`)).status, 409, 'mapel yang diajar tidak bisa dihapus');
  assert.equal((await api('PUT', '/api/wali-nilai', { smt: 1, rows: [{ mapel: mtk, siswa: sis[0], nilai: 101 }] })).status, 400);
  st = (await api('PUT', '/api/wali-nilai', { smt: 1, rows: [{ mapel: mtk, siswa: sis[0], nilai: 82.5 }, { mapel: mtk, siswa: sis[1], nilai: 60 }] })).state;
  assert.deepEqual(st.wnilai.map((x) => x.nilai).sort(), [60, 82.5]);
  st = (await api('PUT', `/api/wali-mapel/${mtk}`, { pakai: false })).state;
  assert.equal(st.wmapel.find((x) => x.id === mtk).pakai, false);
  st = (await api('PUT', '/api/wali-nilai', { smt: 1, rows: [{ mapel: mtk, siswa: sis[1], nilai: null }] })).state;
  assert.equal(st.wnilai.length, 1, 'nilai dikosongkan terhapus');
  const r = await api('POST', '/api/restore', { state: st });
  assert.equal(r.status, 200);
  const baru = r.state.wmapel.find((x) => x.nama === 'Matematika');
  assert.equal(baru.kkm, 70); assert.equal(baru.pakai, false); assert.equal(r.state.wnilai.length, 1); assert.equal(r.state.wmapel.find((x) => x.nama === 'Informatika').ajar !== null, true);
  await srv.close();
});
