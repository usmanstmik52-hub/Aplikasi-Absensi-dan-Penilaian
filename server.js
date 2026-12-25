'use strict';
/*
 * Server lokal Pilar Guru.
 * - Semua perubahan data lewat API ini, divalidasi, dan ditulis ke SQLite dalam transaksi.
 * - Setiap respons perubahan membawa state terbaru dari database, sehingga tampilan selalu = isi database.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultTahun, isiTahunCp, openStore, backupNow, listBackups } = require('./db');
const { GoogleError, muatKonfig, TokenStore, Oauth, Drive, buatPkce } = require('./google');
const { SyncAkun } = require('./sync');

const VERSI = require('./package.json').version;
const JENIS = ['fm', 'sm', 'st', 'sa', 'na']; // na = nilai akhir dari guru mapel (dipakai wali kelas)
const STATUS = ['H', 'S', 'I', 'A', 'B']; // Hadir, Sakit, Izin, Alfa, Bolos
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.json': 'application/json' };

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const newId = () => crypto.randomBytes(6).toString('hex');

/* ---------- validasi ---------- */
function cleanName(v, label, max = 120) {
  if (typeof v !== 'string') bad(`${label} harus berupa teks`);
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) bad(`${label} tidak boleh kosong`);
  if (s.length > max) bad(`${label} terlalu panjang (maksimal ${max} karakter)`);
  return s;
}
const softName = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 120) : '');
function cleanText(v, label, max = 2000) {
  if (v == null) return '';
  if (typeof v !== 'string') bad(`${label} harus berupa teks`);
  const s = v.replace(/\r\n/g, '\n').trim();
  if (s.length > max) bad(`${label} terlalu panjang (maksimal ${max} karakter)`);
  return s;
}
function cleanNisn(v) {
  let s = String(v ?? '').replace(/\s+/g, '');
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
  return s.slice(0, 30);
}
function okDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== v) return false;
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2100;
}
function validDate(v) { if (!okDate(v)) bad('Tanggal tidak valid'); return v; }
function softNilai(v) {
  if (v === '' || v == null || typeof v === 'boolean') return null;
  let n = v;
  if (typeof v === 'string') {
    const t = v.trim().replace(',', '.');
    if (!/^\d+(\.\d+)?$/.test(t)) return null;
    n = Number(t);
  }
  if (typeof n !== 'number' || !isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 100) / 100;
}
function parseNilai(v) {
  const n = softNilai(v);
  if (n == null) bad('Nilai harus berupa angka 0 sampai 100');
  return n;
}
function numRange(v, label, min, max) {
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
  if (typeof n !== 'number' || !isFinite(n) || n < min || n > max) bad(`${label} harus angka ${min} sampai ${max}`);
  return n;
}
function mustId(v, label) { if (typeof v !== 'string' || !v) bad(`${label} tidak valid`); return v; }

/* ---------- keamanan akun ---------- */
const SESI_MS = 12 * 3600 * 1000;
const KODE_ALFABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa 0/O/1/I agar mudah dibaca
function hashSandi(sandi, salt = crypto.randomBytes(16)) {
  return { salt: salt.toString('hex'), hash: crypto.scryptSync(sandi, salt, 64).toString('hex') };
}
function cekHash(sandi, saltHex, hashHex) {
  if (!saltHex || !hashHex) return false;
  const h = crypto.scryptSync(String(sandi), Buffer.from(saltHex, 'hex'), 64), b = Buffer.from(hashHex, 'hex');
  return b.length === h.length && crypto.timingSafeEqual(h, b);
}
function buatKodePemulihan() {
  const b = crypto.randomBytes(16), c = [...b].map((x) => KODE_ALFABET[x % KODE_ALFABET.length]).join('');
  return c.match(/.{4}/g).join('-');
}
const rapikanKode = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function cleanUser(v) {
  const s = cleanName(v, 'Nama pengguna', 40);
  if (s.length < 3) bad('Nama pengguna minimal 3 karakter');
  if (!/^[\p{L}\p{N} ._@-]+$/u.test(s)) bad('Nama pengguna hanya boleh huruf, angka, spasi, titik, garis bawah, @, dan strip');
  return s;
}
function cleanSandi(v, user = '') {
  if (typeof v !== 'string') bad('Kata sandi harus berupa teks');
  if (v.length < 8) bad('Kata sandi minimal 8 karakter');
  if (v.length > 128) bad('Kata sandi terlalu panjang (maksimal 128 karakter)');
  if (user && v.toLowerCase() === user.toLowerCase()) bad('Kata sandi tidak boleh sama dengan nama pengguna');
  return v;
}
function cleanLogo(v) {
  if (typeof v !== 'string') bad('Logo tidak valid');
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m) bad('Logo harus berupa gambar PNG, JPG, atau WEBP');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1.5 * 1024 * 1024) bad('Ukuran logo terlalu besar (maksimal 1,5 MB)');
  const ok = m[1] === 'png' ? buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    : m[1] === 'jpeg' ? buf[0] === 0xff && buf[1] === 0xd8
      : buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!ok) bad('Isi berkas bukan gambar yang valid');
  return v;
}

/* ---------- state ---------- */
function getState(s) {
  const mapel = s.all('SELECT id,nama,kkm FROM mapel ORDER BY rowid').map((m) => ({ id: m.id, nama: m.nama, kkm: m.kkm == null ? null : Number(m.kkm), cp: [] }));
  const mById = new Map(mapel.map((m) => [m.id, m]));
  s.all('SELECT id,mapel_id,kode,nama,isi,ok,kurang,smt,ta,tingkat FROM cp ORDER BY rowid').forEach((c) => {
    const m = mById.get(c.mapel_id);
    if (m) m.cp.push({ id: c.id, kode: c.kode, nama: c.nama, isi: c.isi, ok: c.ok, kurang: c.kurang, smt: c.smt, ta: c.ta, tingkat: c.tingkat });
  });
  const log = s.all('SELECT id,ajar_id,tgl,jenis FROM penilaian ORDER BY rowid').map((p) => ({ id: p.id, aj: p.ajar_id, tgl: p.tgl, jenis: p.jenis, cps: [], nilai: {} }));
  const lById = new Map(log.map((l) => [l.id, l]));
  s.all('SELECT penilaian_id,cp_id FROM penilaian_cp ORDER BY rowid').forEach((r) => { const l = lById.get(r.penilaian_id); if (l) l.cps.push(r.cp_id); });
  s.all('SELECT penilaian_id,siswa_id,nilai FROM nilai').forEach((r) => { const l = lById.get(r.penilaian_id); if (l) l.nilai[r.siswa_id] = String(r.nilai); });
  const abMap = new Map();
  s.all('SELECT ajar_id,tgl,siswa_id,status FROM absensi ORDER BY tgl').forEach((r) => {
    const key = r.ajar_id + '|' + r.tgl;
    let rec = abMap.get(key);
    if (!rec) { rec = { id: key, aj: r.ajar_id, tgl: r.tgl, status: {} }; abMap.set(key, rec); }
    rec.status[r.siswa_id] = r.status;
  });
  const p = Object.fromEntries(s.all('SELECT k,v FROM pengaturan').map((r) => [r.k, r.v]));
  const poin = (k, dflt) => { const n = Number(p['poin_' + k.toLowerCase()]); return isFinite(n) && n >= 0 ? n : dflt; };
  const absenM = s.all('SELECT ajar_id,siswa_id,h,s,i,a,b FROM absensi_manual WHERE h+s+i+a+b>0 ORDER BY rowid').map((r) => ({ aj: r.ajar_id, siswa: r.siswa_id, H: r.h, S: r.s, I: r.i, A: r.a, B: r.b }));
  return {
    tahun: p.tahun, semester: p.semester, kkm: Number(p.kkm),
    periode: Number(p.tampil_periode) || null,
    poin: { H: poin('H', 0), S: poin('S', 0), I: poin('I', 1), A: poin('A', 5), B: poin('B', 5) },
    absenM,
    bobot: { fm: Number(p.bobot_fm), sm: Number(p.bobot_sm), st: Number(p.bobot_st), sa: Number(p.bobot_sa) },
    kelas: s.all('SELECT id,nama FROM kelas ORDER BY rowid').map((r) => ({ id: r.id, nama: r.nama })),
    mapel,
    siswa: s.all('SELECT id,nama,nisn,kelas_id FROM siswa ORDER BY rowid').map((r) => ({ id: r.id, nama: r.nama, nisn: r.nisn, kelas: r.kelas_id })),
    ajar: s.all('SELECT id,kelas_id,mapel_id,done FROM ajar ORDER BY rowid').map((r) => ({ id: r.id, kelas: r.kelas_id, mapel: r.mapel_id, done: !!r.done })),
    log,
    absen: [...abMap.values()],
    wali: s.all('SELECT ta,kelas_id FROM wali_kelas ORDER BY ta').map((r) => ({ ta: r.ta, kelas: r.kelas_id })),
    riwayat: s.all('SELECT siswa_id,ta,kelas_id FROM riwayat_kelas ORDER BY ta').map((r) => ({ siswa: r.siswa_id, ta: r.ta, kelas: r.kelas_id })),
    wmapel: s.all('SELECT id,kelas_id,ta,nama,kkm,ajar_id,pakai FROM wali_mapel ORDER BY rowid').map((r) => ({ id: r.id, kelas: r.kelas_id, ta: r.ta, nama: r.nama, kkm: r.kkm, ajar: r.ajar_id, pakai: !!r.pakai })),
    wnilai: s.all('SELECT wmapel_id,siswa_id,smt,nilai FROM wali_nilai ORDER BY rowid').map((r) => ({ mapel: r.wmapel_id, siswa: r.siswa_id, smt: r.smt, nilai: r.nilai })),
    wrekap: s.all('SELECT siswa_id,ta,smt,s,i,a,langgar,bolos,catatan FROM wali_rekap ORDER BY rowid').map((r) => ({ siswa: r.siswa_id, ta: r.ta, smt: r.smt, S: r.s, I: r.i, A: r.a, P: r.langgar, B: r.bolos, catatan: r.catatan })),
  };
}

/* ---------- siswa ---------- */
function cariDuplikat(s, kelasId, nisn, nama, exceptId = '') {
  if (nisn) {
    const r = s.get('SELECT s.id,s.nama,s.kelas_id,k.nama AS kelas FROM siswa s JOIN kelas k ON k.id=s.kelas_id WHERE s.nisn=? AND s.id<>?', nisn, exceptId);
    if (r) return { id: r.id, jenis: 'nisn', kelas_id: r.kelas_id, pesan: `NISN ${nisn} sudah dipakai ${r.nama} (${r.kelas})` };
  }
  const low = nama.toLowerCase();
  for (const r of s.all('SELECT id,nisn,nama,kelas_id FROM siswa WHERE kelas_id=? AND id<>?', kelasId, exceptId)) {
    if (r.nama.toLowerCase() === low && (!nisn || !r.nisn)) return { id: r.id, jenis: 'nama', kelas_id: r.kelas_id, pesan: `${nama} sudah ada di kelas ini` };
  }
  return null;
}

/* ---------- penilaian ---------- */
function parsePenilaian(s, b, aj) {
  const tgl = validDate(b.tgl);
  if (!JENIS.includes(b.jenis)) bad('Jenis penilaian tidak valid');
  const cps = Array.isArray(b.cps) ? [...new Set(b.cps.map(String))] : [];
  const tk = tingkatKelas((s.get('SELECT nama FROM kelas WHERE id=?', aj.kelas_id) || {}).nama);
  const validCp = new Set(s.all('SELECT id,tingkat FROM cp WHERE mapel_id=?', aj.mapel_id).filter((r) => !r.tingkat || tk == null || r.tingkat === tk).map((r) => r.id));
  for (const c of cps) if (!validCp.has(c)) bad('TP yang dipilih bukan milik mata pelajaran dan tingkat kelas ini');
  if (!b.nilai || typeof b.nilai !== 'object' || Array.isArray(b.nilai)) bad('Nilai wajib diisi');
  const entries = Object.entries(b.nilai);
  if (entries.length > 2000) bad('Terlalu banyak data nilai');
  const sis = new Set(s.all('SELECT id FROM siswa WHERE kelas_id=?', aj.kelas_id).map((r) => r.id));
  const nilai = [];
  for (const [sid, v] of entries) {
    if (v === '' || v == null) continue;
    if (!sis.has(sid)) bad('Ada siswa yang bukan anggota kelas ini');
    nilai.push([sid, parseNilai(v)]);
  }
  if (!nilai.length) bad('Isi minimal satu nilai');
  return { tgl, jenis: b.jenis, cps, nilai };
}
function tulisIsiPenilaian(s, id, p) {
  p.cps.forEach((c) => s.run('INSERT INTO penilaian_cp(penilaian_id,cp_id) VALUES(?,?)', id, c));
  p.nilai.forEach(([sid, n]) => s.run('INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES(?,?,?)', id, sid, n));
}
const ajarAda = (s, id) => s.get('SELECT id,kelas_id,mapel_id FROM ajar WHERE id=?', mustId(id, 'Kelas ajar')) || bad('Kelas ajar tidak ditemukan', 404);

/* ---------- pemulihan / impor seluruh data ---------- */
function wipe(s) {
  ['wali_nilai', 'wali_mapel', 'wali_rekap', 'riwayat_kelas', 'wali_kelas', 'absensi_manual', 'absensi', 'nilai', 'penilaian_cp', 'penilaian', 'ajar', 'siswa', 'cp', 'mapel', 'kelas'].forEach((t) => s.run(`DELETE FROM ${t}`));
}
const cekTingkat = (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 13 ? Number(v) : bad('Tingkat kelas TP tidak valid'));
const ROMAWI = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10, XI: 11, XII: 12, XIII: 13 };
// Tingkat dari nama kelas: "10 TKJ 1", "X TKJ 1", "Kelas 7A" -> 10 / 10 / 7. Tidak terbaca -> null (semua TP boleh dipakai).
function tingkatKelas(nama) {
  const t = String(nama || '').trim().replace(/^kelas\s*/i, '');
  let m = t.match(/^(\d{1,2})(?!\d)/);
  if (m) { const n = Number(m[1]); return n >= 1 && n <= 13 ? n : null; }
  m = t.match(/^(XIII|XII|XI|X|IX|VIII|VII|VI|V|IV|III|II|I)(?![A-Za-z])/i);
  return m ? ROMAWI[m[1].toUpperCase()] : null;
}
const cekSmt = (v) => ([0, 1, 2].includes(Number(v)) ? Number(v) : bad('Semester TP tidak valid'));

// Cadangan lama belum punya semester TP: ditentukan dari tanggal penilaian yang memakainya.
function smtCadangan(st, c) {
  if ([0, 1, 2].includes(c.smt)) return c.smt;
  const set = new Set((Array.isArray(st.log) ? st.log : []).filter((l) => l && okDate(l.tgl) && Array.isArray(l.cps) && l.cps.map(String).includes(String(c.id)))
    .map((l) => (Number(l.tgl.slice(5, 7)) >= 7 ? 1 : 2)));
  return set.size === 2 ? 0 : set.has(2) ? 2 : 1;
}

const cekTa = (v) => (Number.isInteger(v) && v >= 2000 && v <= 2100 ? v : bad('Tahun ajaran TP tidak valid'));

function importState(s, st) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) bad('Isi cadangan tidak valid');
  for (const k of ['kelas', 'mapel', 'siswa', 'ajar']) if (!Array.isArray(st[k])) bad(`Cadangan tidak valid: bagian "${k}" tidak ada`);
  const warn = [];
  const W = (m) => { if (warn.length < 50) warn.push(m); };
  const okId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v);
  const used = { kelas: new Set(), mapel: new Set(), cp: new Set(), siswa: new Set(), ajar: new Set(), pen: new Set() };
  const take = (set, v) => { let id = okId(v) && !set.has(v) ? v : newId(); while (set.has(id)) id = newId(); set.add(id); return id; };
  wipe(s);

  const kmap = new Map(), kByName = new Map(), kNama = new Map();
  for (const k of st.kelas) {
    const nama = softName(k && k.nama);
    if (!nama) { W('Kelas tanpa nama dilewati'); continue; }
    const low = nama.toLowerCase();
    if (kByName.has(low)) { kmap.set(String(k.id), kByName.get(low)); W(`Kelas ganda "${nama}" digabung`); continue; }
    const id = take(used.kelas, k.id);
    s.run('INSERT INTO kelas(id,nama) VALUES(?,?)', id, nama);
    kByName.set(low, id); kmap.set(String(k.id), id); kNama.set(id, nama);
  }
  const mmap = new Map(), mByName = new Map(), cmap = new Map(), cpMapel = new Map();
  for (const m of st.mapel) {
    const nama = softName(m && m.nama);
    if (!nama) { W('Mapel tanpa nama dilewati'); continue; }
    const low = nama.toLowerCase();
    let mid = mByName.get(low);
    if (mid) W(`Mapel ganda "${nama}" digabung`);
    else { mid = take(used.mapel, m.id); s.run('INSERT INTO mapel(id,nama,kkm) VALUES(?,?,?)', mid, nama, (m.kkm != null && m.kkm !== '' && isFinite(Number(m.kkm)) && Number(m.kkm) >= 0 && Number(m.kkm) <= 100) ? Math.round(Number(m.kkm)) : null); mByName.set(low, mid); }
    mmap.set(String(m.id), mid);
    const have = new Map(s.all('SELECT id,nama,smt,ta,tingkat FROM cp WHERE mapel_id=?', mid).map((c) => [c.ta + '|' + c.smt + '|' + c.tingkat + '|' + c.nama.toLowerCase(), c.id]));
    let n = have.size;
    for (const c of Array.isArray(m.cp) ? m.cp : []) {
      const cn = softName(c && c.nama);
      if (!cn) { W(`TP tanpa nama pada ${nama} dilewati`); continue; }
      const smt = smtCadangan(st, c), ta = Number.isInteger(c.ta) && c.ta >= 2000 && c.ta <= 2100 ? c.ta : 0, tingkat = Number.isInteger(c.tingkat) && c.tingkat >= 0 && c.tingkat <= 13 ? c.tingkat : 0, kunci = ta + '|' + smt + '|' + tingkat + '|' + cn.toLowerCase();
      let cid = have.get(kunci);
      if (!cid) {
        n++;
        cid = take(used.cp, c.id);
        s.run('INSERT INTO cp(id,mapel_id,kode,nama,isi,ok,kurang,smt,ta,tingkat) VALUES(?,?,?,?,?,?,?,?,?,?)', cid, mid, softName(c.kode).replace(/^CP-(?=\d)/, 'TP-') || `TP-${n}`, cn.replace(/^CP (?=\d)/, 'TP '),
          String(c.isi ?? '').slice(0, 2000), String(c.ok ?? '').slice(0, 2000), String(c.kurang ?? '').slice(0, 2000), smt, ta, tingkat);
        have.set(kunci, cid);
      }
      cmap.set(String(c.id), cid); cpMapel.set(cid, mid);
    }
  }
  const smap = new Map(), sKelas = new Map();
  for (const x of st.siswa) {
    const kid = kmap.get(String(x && x.kelas)), nama = softName(x && x.nama);
    if (!kid || !nama) { W('Siswa tanpa kelas atau nama dilewati'); continue; }
    let nisn = cleanNisn(x.nisn), dup = cariDuplikat(s, kid, nisn, nama);
    if (dup && dup.jenis === 'nisn' && dup.kelas_id !== kid) { W(`NISN ${nisn} ganda di kelas lain, NISN ${nama} dikosongkan`); nisn = ''; dup = cariDuplikat(s, kid, nisn, nama); }
    if (dup) { smap.set(String(x.id), dup.id); W(`Siswa ganda "${nama}" digabung`); continue; }
    const id = take(used.siswa, x.id);
    s.run('INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES(?,?,?,?)', id, kid, nisn, nama);
    smap.set(String(x.id), id); sKelas.set(id, kid);
  }
  const taOk = (v) => Number.isInteger(v) && v >= 2000 && v <= 2100;
  const n999 = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 999 ? n : 0; };
  for (const w of Array.isArray(st.wali) ? st.wali : []) {
    const kid = kmap.get(String(w && w.kelas));
    if (kid && taOk(w.ta)) s.run('INSERT OR REPLACE INTO wali_kelas(ta,kelas_id) VALUES(?,?)', w.ta, kid);
  }
  for (const r of Array.isArray(st.riwayat) ? st.riwayat : []) {
    const sid = smap.get(String(r && r.siswa)), kid = kmap.get(String(r && r.kelas));
    if (sid && kid && taOk(r.ta)) s.run('INSERT OR REPLACE INTO riwayat_kelas(siswa_id,ta,kelas_id) VALUES(?,?,?)', sid, r.ta, kid);
  }
  for (const r of Array.isArray(st.wrekap) ? st.wrekap : []) {
    const sid = smap.get(String(r && r.siswa));
    if (sid && taOk(r.ta) && [1, 2].includes(r.smt)) s.run('INSERT OR REPLACE INTO wali_rekap(siswa_id,ta,smt,s,i,a,langgar,bolos,catatan) VALUES(?,?,?,?,?,?,?,?,?)', sid, r.ta, r.smt, n999(r.S), n999(r.I), n999(r.A), n999(r.P), n999(r.B), String(r.catatan ?? '').slice(0, 1000));
  }
  const amap = new Map(), aKey = new Map(), aInfo = new Map();
  for (const a of st.ajar) {
    const kid = kmap.get(String(a && a.kelas)), mid = mmap.get(String(a && a.mapel));
    if (!kid || !mid) { W('Kelas ajar dengan kelas/mapel tidak dikenal dilewati'); continue; }
    const key = kid + '|' + mid;
    let id = aKey.get(key);
    if (id) W('Kelas ajar ganda digabung');
    else { id = take(used.ajar, a.id); s.run('INSERT INTO ajar(id,kelas_id,mapel_id,done) VALUES(?,?,?,?)', id, kid, mid, a.done ? 1 : 0); aKey.set(key, id); aInfo.set(id, { kid, mid }); }
    amap.set(String(a.id), id);
  }
  let nPen = 0;
  for (const l of Array.isArray(st.log) ? st.log : []) {
    const aid = amap.get(String(l && l.aj)), info = aInfo.get(aid);
    if (!info || !okDate(l.tgl) || !JENIS.includes(l.jenis)) { W('Penilaian dengan data tidak valid dilewati'); continue; }
    const rawCps = Array.isArray(l.cps) ? l.cps : (l.cp ? [l.cp] : []);
    const cps = [...new Set(rawCps.map((c) => cmap.get(String(c))).filter((c) => c && cpMapel.get(c) === info.mid))];
    const nilai = new Map();
    for (const [sid, v] of Object.entries(l.nilai && typeof l.nilai === 'object' ? l.nilai : {})) {
      const ns = smap.get(sid), n = softNilai(v);
      if (!ns || n == null || sKelas.get(ns) !== info.kid) { if (v !== '' && v != null) W('Satu nilai tidak valid dilewati'); continue; }
      if (!nilai.has(ns)) nilai.set(ns, n);
    }
    if (!nilai.size) { W('Penilaian tanpa nilai dilewati'); continue; }
    const pid = take(used.pen, l.id);
    s.run('INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES(?,?,?,?,?)', pid, null, aid, l.tgl, l.jenis);
    tulisIsiPenilaian(s, pid, { cps, nilai: [...nilai] });
    nPen++;
  }
  for (const r of Array.isArray(st.absen) ? st.absen : []) {
    const aid = amap.get(String(r && r.aj)), info = aInfo.get(aid);
    if (!info || !okDate(r.tgl)) { W('Absensi dengan data tidak valid dilewati'); continue; }
    for (const [sid, stt] of Object.entries(r.status && typeof r.status === 'object' ? r.status : {})) {
      const ns = smap.get(sid);
      if (!ns || sKelas.get(ns) !== info.kid || !STATUS.includes(stt)) { W('Satu data absensi tidak valid dilewati'); continue; }
      s.run('INSERT OR IGNORE INTO absensi(ajar_id,tgl,siswa_id,status) VALUES(?,?,?,?)', aid, r.tgl, ns, stt);
    }
  }
  for (const r of Array.isArray(st.absenM) ? st.absenM : []) {
    const aid = amap.get(String(r && r.aj)), info = aInfo.get(aid), ns = smap.get(String(r && r.siswa));
    if (!info || !ns || sKelas.get(ns) !== info.kid) { W('Satu rekap kehadiran manual tidak valid dilewati'); continue; }
    const v = ['H', 'S', 'I', 'A', 'B'].map((k) => { const n = Number(r[k]); return Number.isInteger(n) && n >= 0 && n <= 999 ? n : 0; });
    if (v.some((n) => n > 0)) s.run('INSERT OR REPLACE INTO absensi_manual(ajar_id,siswa_id,h,s,i,a,b) VALUES(?,?,?,?,?,?,?)', aid, ns, ...v);
  }
  const set = (k, v) => s.run('INSERT INTO pengaturan(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));
  isiTahunCp(s);
  for (const k of ['H', 'S', 'I', 'A', 'B']) { const n = Number(st.poin && st.poin[k]); if (isFinite(n) && n >= 0 && n <= 100) set('poin_' + k.toLowerCase(), n); }
  if (typeof st.tahun === 'string' && st.tahun.trim()) set('tahun', st.tahun.trim().slice(0, 20));
  if (typeof st.semester === 'string' && st.semester.trim()) set('semester', st.semester.trim().slice(0, 20));
  const kkm = Number(st.kkm); if (isFinite(kkm) && kkm >= 0 && kkm <= 100) set('kkm', kkm);
  for (const k of ['fm', 'sm', 'st', 'sa']) { const b = Number(st.bobot && st.bobot[k]); if (isFinite(b) && b >= 0 && b <= 100) set('bobot_' + k, b); }
  const wmap = new Map();
  for (const w of Array.isArray(st.wmapel) ? st.wmapel : []) {
    const kid = kmap.get(String(w && w.kelas)), nama = String(w && w.nama || '').trim().slice(0, 120);
    if (!kid || !nama || !taOk(w.ta)) continue;
    const id = newId(), kk = Number(w.kkm), aid = amap.get(String(w.ajar)) || null;
    try { s.run('INSERT INTO wali_mapel(id,kelas_id,ta,nama,kkm,ajar_id,pakai) VALUES(?,?,?,?,?,?,?)', id, kid, w.ta, nama, Number.isInteger(kk) && kk >= 0 && kk <= 100 ? kk : null, aid, w.pakai === false ? 0 : 1); wmap.set(String(w.id), id); } catch (_) { /* nama ganda diabaikan */ }
  }
  for (const n of Array.isArray(st.wnilai) ? st.wnilai : []) {
    const wid = wmap.get(String(n && n.mapel)), sid = smap.get(String(n && n.siswa)), v = Number(n && n.nilai);
    if (wid && sid && [1, 2].includes(n.smt) && isFinite(v) && v >= 0 && v <= 100) s.run('INSERT OR REPLACE INTO wali_nilai(wmapel_id,siswa_id,smt,nilai) VALUES(?,?,?,?)', wid, sid, n.smt, Math.round(v * 100) / 100);
  }
  const c = (t) => s.get(`SELECT COUNT(*) AS n FROM ${t}`).n;
  return { ringkasan: { kelas: c('kelas'), mapel: c('mapel'), cp: c('cp'), siswa: c('siswa'), ajar: c('ajar'), penilaian: nPen, absensi: c('absensi') }, peringatan: warn };
}

function demoState() {
  const sn = ['Andi Pratama', 'Siti Rahma', 'Budi Santoso', 'Dewi Lestari', 'Eko Prasetyo', 'Fitri Handayani'];
  const st = {
    kelas: [{ id: 'k1', nama: 'XI TKJ 1' }, { id: 'k2', nama: 'XI TKJ 2' }],
    mapel: [
      { id: 'm1', nama: 'Matematika', cp: [
        { id: 'c1', kode: 'TP-1', nama: 'Bilangan', isi: 'Peserta didik mampu memahami dan menyelesaikan masalah bilangan.', ok: 'Mampu menyelesaikan masalah bilangan dengan tepat.', kurang: 'Perlu meningkatkan pemahaman operasi bilangan.' },
        { id: 'c2', kode: 'TP-2', nama: 'Aljabar', isi: '', ok: 'Mampu menerapkan konsep aljabar dalam masalah sehari-hari.', kurang: 'Perlu meningkatkan keterampilan aljabar.' }] },
      { id: 'm2', nama: 'Informatika', cp: [{ id: 'c3', kode: 'TP-1', nama: 'Berpikir komputasional', isi: '', ok: 'Mampu menyusun algoritma sederhana.', kurang: 'Perlu berlatih menyusun algoritma.' }] }],
    siswa: sn.map((n, i) => ({ id: 's' + i, nama: n, nisn: '00123456' + (70 + i), kelas: 'k1' }))
      .concat(['Gilang Ramadhan', 'Hana Putri', 'Indra Wijaya'].map((n, i) => ({ id: 't' + i, nama: n, nisn: '', kelas: 'k2' }))),
    ajar: [{ id: 'a1', kelas: 'k1', mapel: 'm1', done: false }, { id: 'a2', kelas: 'k1', mapel: 'm2', done: false }, { id: 'a3', kelas: 'k2', mapel: 'm1', done: false }],
    log: [], absen: [],
  };
  [['2026-07-20', 'fm', ['c1']], ['2026-07-27', 'fm', ['c1']], ['2026-08-03', 'fm', ['c2']], ['2026-08-10', 'sm', ['c1', 'c2']], ['2026-08-24', 'st', []]].forEach(([tgl, jenis, cps], j) => {
    const nilai = {}, status = {};
    sn.forEach((n, i) => { nilai['s' + i] = String(58 + ((i * 7 + j * 11) % 38)); status['s' + i] = (i + j) % 6 === 0 && j % 2 === 0 ? 'S' : (i * j) % 7 === 3 ? 'A' : 'H'; });
    st.log.push({ id: 'l' + j, aj: 'a1', tgl, jenis, cps, nilai });
    st.absen.push({ aj: 'a1', tgl, status });
  });
  return st;
}

/* ---------- server ---------- */
function start(opts = {}) {
  const dataDir = opts.dataDir || process.env.PGM_DATA_DIR || path.join(__dirname, 'data');
  const staticDir = opts.staticDir || path.join(__dirname, 'public');
  const lokal = openStore(dataDir);
  const { file: dbFile, backupDir, warning } = lokal;
  // "Ruang kerja" = satu database beserta berkas pendukungnya. Akun lokal (tanpa Google) memakai database lama;
  // setiap akun Google punya database sendiri di folder akun/<id>.
  const legacy = { jenis: 'lokal', store: lokal.store, dir: dataDir, file: dbFile, backupDir, warning };
  const ruang = new Map(); // id akun Google -> ruang kerja yang sedang terbuka
  let s = legacy.store; // database yang dipakai permintaan yang sedang diproses (diatur ulang di setiap permintaan)
  const logFile = path.join(dataDir, 'error.log');
  const logErr = (e) => { try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${e && e.stack || e}\n`); } catch { /* abaikan */ } };
  let port = 0;
  let closed = false;

  const konfig = opts.google !== undefined ? opts.google : muatKonfig([path.join(dataDir, 'google-config.json'), path.join(__dirname, 'google-config.json')]);
  const oauth = konfig ? new Oauth(konfig) : null;
  const drive = konfig ? (opts.drive || new Drive(konfig)) : null;
  const tokens = new TokenStore(path.join(dataDir, 'google-akun.json'), opts.enkripsi);

  const autoBackup = () => {
    for (const w of [legacy, ...ruang.values()]) {
      try {
        const last = listBackups(w.backupDir)[0];
        if (!last || Date.now() - last.mtimeMs > 12 * 3600 * 1000) backupNow(w.store, w.backupDir, 'otomatis');
      } catch (e) { logErr(e); }
    }
  };
  autoBackup();
  const timer = setInterval(autoBackup, 3600 * 1000);
  timer.unref();

  const routes = [];
  const R = (m, p, h) => routes.push({ m, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), h });
  const withState = (o = {}) => ({ ok: true, ...o, state: getState(s) });

  /* ---------- akun, sesi, tampilan ---------- */
  const getP = (k) => { const r = s.get('SELECT v FROM pengaturan WHERE k=?', k); return r ? r.v : ''; };
  const setP = (k, v) => s.run('INSERT INTO pengaturan(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));
  const denganToko = (st, fn) => { const t = s; s = st; try { return fn(); } finally { s = t; } };
  const sessions = new Map(); // token -> { exp, ws }
  const cookieName = () => 'pgm_sid_' + port;
  const bacaCookie = (req) => {
    const m = String(req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(cookieName() + '='));
    return m ? m.slice(cookieName().length + 1) : '';
  };
  const sesiDari = (req) => {
    const t = bacaCookie(req), x = t && sessions.get(t);
    if (!x) return null;
    if (x.exp < Date.now()) { sessions.delete(t); return null; }
    x.exp = Date.now() + SESI_MS;
    return { token: t, ws: x.ws };
  };
  const bukaSesi = (ctx, ws = legacy) => {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { exp: Date.now() + SESI_MS, ws });
    ctx.cookies.push(`${cookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict`);
  };
  const tutupSemuaSesi = (kecuali) => { for (const t of [...sessions.keys()]) if (t !== kecuali) sessions.delete(t); };
  // Pembatasan percobaan: setelah 5 kali gagal, tunggu makin lama (30 detik hingga 15 menit).
  const gagal = { n: 0, sampai: 0 };
  const jagaPercobaan = () => {
    const sisa = Math.ceil((gagal.sampai - Date.now()) / 1000);
    if (sisa > 0) bad(`Terlalu banyak percobaan gagal. Coba lagi dalam ${sisa} detik.`, 429);
  };
  const catatGagal = () => { gagal.n++; if (gagal.n >= 5) gagal.sampai = Date.now() + Math.min(30 * 2 ** (gagal.n - 5), 900) * 1000; };
  const akun = () => ({ nama: getP('auth_user'), salt: getP('auth_salt'), hash: getP('auth_hash'), rsalt: getP('auth_rsalt'), rhash: getP('auth_rhash') });
  const simpanSandi = (sandi) => { const h = hashSandi(sandi); setP('auth_salt', h.salt); setP('auth_hash', h.hash); };
  const simpanKode = () => { const kode = buatKodePemulihan(), h = hashSandi(rapikanKode(kode)); setP('auth_rsalt', h.salt); setP('auth_rhash', h.hash); return kode; };
  // Tema tampilan disimpan di database (bukan di localStorage browser), supaya tetap ada
  // walau aplikasi ditutup lalu dibuka lagi (port server berubah tiap peluncuran).
  const PALET = ['klasik', 'samudra', 'rimba', 'kertas', 'aurora', 'senja', 'porselen', 'sakura'];
  const temaTersimpan = () => {
    const t = getP('tampil_tema'), p = getP('tampil_pal');
    return { tema: t === 'light' || t === 'dark' ? t : '', pal: PALET.includes(p) ? p : 'klasik' };
  };
  const WBATAS0 = { A: 3, I: 5, S: 5 };
  const prefTersimpan = () => {
    let wb = {};
    try { wb = JSON.parse(getP('tampil_wbatas') || '{}'); } catch { /* rusak: pakai bawaan */ }
    const o = { ...WBATAS0 };
    for (const k of Object.keys(WBATAS0)) { const n = Number(wb && wb[k]); if (Number.isInteger(n) && n >= 1 && n <= 999) o[k] = n; }
    return { mode: getP('tampil_mode') === 'wali' ? 'wali' : 'mapel', wbatas: o };
  };
  const tampilan = () => ({ logo: getP('tampil_logo'), sekolah: getP('tampil_sekolah'), ...temaTersimpan(), ...prefTersimpan() });
  // Halaman login dibuka sebelum ada sesi, jadi temanya selalu dibaca dari database lokal.
  // Bila tema diubah saat masuk lewat akun Google (database akun terpisah), salin juga
  // ke database lokal supaya halaman login ikut berubah di peluncuran berikutnya.
  const cerminTema = (ws) => {
    if (!ws || ws === legacy || ws.store === legacy.store) return;
    try {
      const t = denganToko(ws.store, temaTersimpan);
      if (!t.tema) return;
      denganToko(legacy.store, () => {
        if (getP('tampil_tema') !== t.tema) setP('tampil_tema', t.tema);
        if (getP('tampil_pal') !== t.pal) setP('tampil_pal', t.pal);
      });
    } catch (e) { logErr(e); /* tema login hanya tambahan; jangan ganggu permintaan utama */ }
  };

  const lokalPunyaData = () => { try { return ['kelas', 'mapel', 'siswa'].some((t) => legacy.store.get(`SELECT COUNT(*) AS n FROM ${t}`).n > 0); } catch { return false; } };
  R('GET', '/api/publik', ({ req }) => {
    const se = sesiDari(req), a = denganToko(legacy.store, akun);
    const g = !!se && se.ws.jenis === 'google', masuk = !!se && (g || !!a.nama);
    if (g) cerminTema(se.ws); // pengguna yang sudah memilih tema sebelum perbaikan ini ikut tersalin
    return {
      ok: true, terdaftar: !!a.nama, lokalAda: lokalPunyaData(), masuk, jenis: masuk ? se.ws.jenis : '', nama: masuk ? (g ? se.ws.nama : a.nama) : '', email: masuk && g ? se.ws.email : '',
      guru: masuk ? getP('tampil_guru') : '', versi: VERSI, google: { dikonfigurasi: !!oauth, akun: tokens.daftar() }, ...tampilan(),
    };
  });
  R('POST', '/api/daftar', ({ body: b, ctx }) => {
    const out = s.tx(() => {
      if (akun().nama) bad('Akun sudah dibuat. Silakan masuk.', 409);
      const nama = cleanUser(b.nama), sandi = cleanSandi(b.sandi, nama);
      setP('auth_user', nama); simpanSandi(sandi);
      return { nama, kodePemulihan: simpanKode() };
    });
    bukaSesi(ctx);
    return { ok: true, ...out };
  });
  R('POST', '/api/login', ({ body: b, ctx }) => {
    jagaPercobaan();
    const a = akun();
    if (!a.nama) bad('Belum ada akun. Buat akun terlebih dahulu.', 409);
    const namaOk = typeof b.nama === 'string' && b.nama.trim().toLowerCase() === a.nama.toLowerCase();
    const sandiOk = cekHash(typeof b.sandi === 'string' ? b.sandi : '', a.salt, a.hash); // selalu dihitung agar waktu respons sama
    if (!namaOk || !sandiOk) { catatGagal(); bad('Nama pengguna atau kata sandi salah', 401); }
    gagal.n = 0; gagal.sampai = 0;
    bukaSesi(ctx);
    return { ok: true, nama: a.nama };
  });
  R('POST', '/api/logout', async ({ req, body: b, ctx }) => {
    const t = bacaCookie(req), se = t && sessions.get(t);
    if (t) sessions.delete(t);
    ctx.cookies.push(`${cookieName()}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    if (se && se.ws.jenis === 'google') await lepasRuang(se.ws, !!b.lupakan);
    return { ok: true };
  });
  R('POST', '/api/pulihkan', ({ body: b, ctx }) => {
    jagaPercobaan();
    const a = akun();
    if (!a.nama) bad('Belum ada akun.', 409);
    const kode = rapikanKode(b.kode);
    if (!kode || !cekHash(kode, a.rsalt, a.rhash)) { catatGagal(); bad('Kode pemulihan salah', 401); }
    const sandi = cleanSandi(b.sandiBaru, a.nama);
    gagal.n = 0; gagal.sampai = 0;
    const kodeBaru = s.tx(() => { simpanSandi(sandi); return simpanKode(); });
    tutupSemuaSesi(); bukaSesi(ctx);
    return { ok: true, nama: a.nama, kodePemulihan: kodeBaru };
  });
  R('PUT', '/api/akun/sandi', ({ req, body: b, ws }) => {
    if (ws.jenis !== 'lokal') bad('Akun Google tidak memakai kata sandi aplikasi');
    jagaPercobaan();
    const a = akun();
    if (!cekHash(typeof b.lama === 'string' ? b.lama : '', a.salt, a.hash)) { catatGagal(); bad('Kata sandi saat ini salah', 401); }
    const baru = cleanSandi(b.baru, a.nama);
    gagal.n = 0; gagal.sampai = 0;
    s.tx(() => simpanSandi(baru));
    tutupSemuaSesi(bacaCookie(req));
    return { ok: true };
  });
  R('POST', '/api/akun/kode-baru', ({ body: b, ws }) => {
    if (ws.jenis !== 'lokal') bad('Akun Google tidak memakai kode pemulihan aplikasi');
    jagaPercobaan();
    const a = akun();
    if (!cekHash(typeof b.sandi === 'string' ? b.sandi : '', a.salt, a.hash)) { catatGagal(); bad('Kata sandi salah', 401); }
    gagal.n = 0; gagal.sampai = 0;
    return { ok: true, kodePemulihan: s.tx(() => simpanKode()) };
  });
  R('PUT', '/api/tampilan', ({ body: b, ws }) => {
    s.tx(() => {
      if (b.sekolah !== undefined) {
        const v = typeof b.sekolah === 'string' ? b.sekolah.replace(/\s+/g, ' ').trim() : bad('Nama sekolah harus berupa teks');
        if (v.length > 80) bad('Nama sekolah terlalu panjang (maksimal 80 karakter)');
        setP('tampil_sekolah', v);
      }
      if (b.guru !== undefined) {
        const g = typeof b.guru === 'string' ? b.guru.replace(/\s+/g, ' ').trim() : bad('Nama guru harus berupa teks');
        if (g.length > 80) bad('Nama guru terlalu panjang (maksimal 80 karakter)');
        setP('tampil_guru', g);
      }
      if (b.tema !== undefined) {
        if (b.tema !== 'light' && b.tema !== 'dark') bad('Mode tampilan harus terang atau gelap');
        setP('tampil_tema', b.tema);
      }
      if (b.pal !== undefined) {
        if (typeof b.pal !== 'string' || !PALET.includes(b.pal)) bad('Model tampilan tidak dikenal');
        setP('tampil_pal', b.pal);
      }
      if (b.mode !== undefined) {
        if (b.mode !== 'mapel' && b.mode !== 'wali') bad('Mode harus guru mapel atau wali kelas');
        setP('tampil_mode', b.mode);
      }
      if (b.periode !== undefined) {
        // Periode yang dipilih: tahun awal x 2 + semester (0 = Ganjil, 1 = Genap).
        if (!Number.isInteger(b.periode) || b.periode < 4000 || b.periode > 4201) bad('Periode tidak valid');
        setP('tampil_periode', b.periode);
      }
      if (b.wbatas !== undefined) {
        const w = b.wbatas, o = { ...prefTersimpan().wbatas };
        if (!w || typeof w !== 'object' || Array.isArray(w)) bad('Batas ketidakhadiran tidak valid');
        for (const k of Object.keys(w)) {
          if (!(k in WBATAS0)) bad('Batas ketidakhadiran tidak dikenal');
          if (!Number.isInteger(w[k]) || w[k] < 1 || w[k] > 999) bad('Batas ketidakhadiran harus 1 sampai 999');
          o[k] = w[k];
        }
        setP('tampil_wbatas', JSON.stringify(o));
      }
      if (b.logo === null) s.run("DELETE FROM pengaturan WHERE k='tampil_logo'");
      else if (b.logo !== undefined) setP('tampil_logo', cleanLogo(b.logo));
    });
    cerminTema(ws);
    return { ok: true, ...tampilan(), guru: getP('tampil_guru') };
  });

  /* ---------- masuk dengan Google + sinkronisasi Drive ---------- */
  const batas = (p, ms) => new Promise((res) => { const t = setTimeout(() => res(null), ms); t.unref(); Promise.resolve(p).then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); }); });
  const idAkun = (sub) => crypto.createHash('sha256').update(String(sub)).digest('hex').slice(0, 20);
  const redirectUri = () => `http://127.0.0.1:${port}/api/google/callback`;
  const pending = new Map(); // state -> { poll, verifier, ingat, dibuat, hasil, galat }
  const bersihkanPending = () => { for (const [k, p] of pending) if (Date.now() - p.dibuat > 5 * 60 * 1000) pending.delete(k); };

  async function tokenAkun(ws) {
    if (ws.tok.access && ws.tok.exp > Date.now() + 60000) return ws.tok.access;
    if (!oauth || !ws.tok.refresh) throw new GoogleError('masuk', 'Masuk ke Google untuk menyinkronkan data.');
    try { const t = await oauth.segarkan(ws.tok.refresh); ws.tok.access = t.access; ws.tok.exp = t.exp; return t.access; }
    catch (e) { if (e.jenis === 'masuk') { ws.tok.refresh = null; ws.tok.access = null; tokens.hapus(ws.id); } throw e; }
  }
  function bukaRuang({ id, email, nama }) {
    let ws = ruang.get(id);
    if (!ws) {
      const dir = path.join(dataDir, 'akun', id), o = openStore(dir);
      ws = { jenis: 'google', id, store: o.store, dir, file: o.file, backupDir: o.backupDir, warning: o.warning, email, nama, tok: { refresh: null, access: null, exp: 0 } };
      ws.sync = new SyncAkun({ store: ws.store, dir, drive, versi: VERSI, tokenFn: () => tokenAkun(ws) });
      ws.sync.log = logErr;
      ruang.set(id, ws);
    }
    ws.email = email; ws.nama = nama;
    return ws;
  }
  // Dipanggil saat keluar: kirim perubahan terakhir, lalu tutup database akun itu bila tidak ada sesi lain yang memakainya.
  async function lepasRuang(ws, lupa) {
    if ([...sessions.values()].some((x) => x.ws === ws)) return;
    await ws.sync.tutup(8000);
    if (lupa) { if (oauth && ws.tok.refresh) await oauth.cabut(ws.tok.refresh); tokens.hapus(ws.id); }
    ruang.delete(ws.id);
    try { ws.store.close(); } catch { /* sudah tertutup */ }
  }
  const halamanBalik = (ok, pesan) => ({ __html: `<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pilar Guru</title><body style="font-family:system-ui,sans-serif;background:#14100d;color:#f1ead7;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:420px;padding:32px;text-align:center"><div style="font-size:44px">${ok ? '&#10003;' : '&#10007;'}</div><h2 style="margin:8px 0">${ok ? 'Berhasil masuk' : 'Gagal masuk'}</h2><p style="color:#bdb7a5;line-height:1.6">${pesan.replace(/[<>&]/g, '')}</p></div></body></html>` });

  R('POST', '/api/google/mulai', ({ body: b }) => {
    if (!oauth) bad('Masuk dengan Google belum dikonfigurasi. Lihat README (bagian Masuk dengan Google).', 400);
    bersihkanPending();
    if (pending.size >= 10) bad('Terlalu banyak proses masuk yang tertunda. Coba lagi sebentar.', 429);
    const { verifier, challenge } = buatPkce(), state = crypto.randomBytes(24).toString('hex'), poll = crypto.randomBytes(24).toString('hex');
    pending.set(state, { poll, verifier, ingat: b.ingat !== false, dibuat: Date.now(), hasil: null, galat: '' });
    return { ok: true, url: oauth.url({ redirect: redirectUri(), state, challenge }), poll };
  });
  R('GET', '/api/google/callback', async ({ query }) => {
    const p = pending.get(query.get('state') || '');
    if (!p || p.hasil || p.galat) return halamanBalik(false, 'Permintaan masuk tidak dikenal atau sudah kedaluwarsa. Tutup halaman ini dan coba lagi dari aplikasi.');
    if (query.get('error')) { p.galat = query.get('error') === 'access_denied' ? 'Masuk dibatalkan.' : 'Google menolak: ' + query.get('error'); return halamanBalik(false, p.galat); }
    try {
      p.hasil = await oauth.tukar(query.get('code') || '', p.verifier, redirectUri());
      return halamanBalik(true, 'Kembali ke aplikasi Pilar Guru. Halaman ini boleh ditutup.');
    } catch (e) { p.galat = e.message; return halamanBalik(false, e.message); }
  });
  R('GET', '/api/google/tunggu', async ({ query, ctx }) => {
    const entri = [...pending.entries()].find(([, p]) => p.poll === query.get('poll'));
    if (!entri) bad('Proses masuk tidak ditemukan atau sudah kedaluwarsa', 404);
    const [state, p] = entri;
    if (p.galat) { pending.delete(state); return { ok: true, status: 'gagal', error: p.galat }; }
    if (!p.hasil) return { ok: true, status: 'menunggu' };
    pending.delete(state);
    const h = p.hasil, ws = bukaRuang({ id: idAkun(h.profil.sub), email: h.profil.email, nama: h.profil.nama });
    ws.tok = { refresh: h.refresh, access: h.access, exp: h.exp };
    if (p.ingat) tokens.simpan({ id: ws.id, email: ws.email, nama: ws.nama, refresh: h.refresh }); else tokens.hapus(ws.id);
    ws.sync.berhenti = false; ws.sync.mulaiBerkala();
    await batas(ws.sync.sekarang(), 25000); // perangkat baru: unduh data dari Drive sebelum tampilan dibuka
    bukaSesi(ctx, ws);
    return { ok: true, status: 'selesai', nama: ws.nama, email: ws.email, sinkron: ws.sync.status() };
  });
  R('POST', '/api/google/batal', ({ body: b }) => {
    for (const [k, p] of pending) if (p.poll === b.poll) pending.delete(k);
    return { ok: true };
  });
  // "Lanjutkan sebagai ...": memakai akun yang diingat di komputer ini tanpa harus online.
  R('POST', '/api/google/lanjut', ({ body: b, ctx }) => {
    const t = tokens.ambil(String(b.id || ''));
    if (!t) bad('Akun itu belum diingat di komputer ini. Masuk dengan Google.', 404);
    const ws = bukaRuang({ id: t.id, email: t.email, nama: t.nama });
    ws.tok.refresh = t.refresh;
    ws.sync.berhenti = false; ws.sync.mulaiBerkala(); ws.sync.jadwalkan(1500);
    bukaSesi(ctx, ws);
    return { ok: true, nama: ws.nama, email: ws.email };
  });
  R('GET', '/api/sync/status', ({ ws }) => (ws.jenis === 'google' ? { ok: true, aktif: true, email: ws.email, nama: ws.nama, ...ws.sync.status() } : { ok: true, aktif: false }));
  R('POST', '/api/sync/sekarang', async ({ ws }) => {
    if (ws.jenis !== 'google') bad('Sinkronisasi hanya untuk akun Google');
    await batas(ws.sync.sekarang(), 25000);
    return { ok: true, aktif: true, email: ws.email, nama: ws.nama, ...ws.sync.status() };
  });
  // Memindahkan data dari akun lokal lama ke akun Google ini (hanya bila akun Google ini masih kosong).
  R('POST', '/api/sync/salin-lokal', ({ body: b, ws }) => {
    if (ws.jenis !== 'google') bad('Hanya tersedia di akun Google');
    const a = denganToko(legacy.store, akun);
    if (a.nama && !cekHash(typeof b.sandi === 'string' ? b.sandi : '', a.salt, a.hash)) { catatGagal(); bad('Kata sandi akun lokal salah', 401); }
    const n = (st, t) => st.get(`SELECT COUNT(*) AS n FROM ${t}`).n;
    if (n(legacy.store, 'kelas') + n(legacy.store, 'mapel') === 0) bad('Tidak ada data di akun lokal', 404);
    if (n(s, 'kelas') + n(s, 'mapel') + n(s, 'siswa') > 0) bad('Akun Google ini sudah berisi data. Salin hanya bisa dilakukan saat masih kosong.', 409);
    const st = getState(legacy.store);
    const hasil = s.tx(() => {
      const r = importState(s, st);
      for (const k of ['tampil_logo', 'tampil_sekolah', 'tampil_guru', 'tampil_tema', 'tampil_pal', 'tampil_mode', 'tampil_wbatas', 'tampil_periode']) {
        const v = denganToko(legacy.store, () => getP(k)); if (v) setP(k, v);
      }
      return r;
    });
    ws.sync.jadwalkan(500);
    return withState(hasil);
  });

  R('GET', '/api/ping', () => ({ ok: true }));
  R('GET', '/api/state', () => ({ ok: true, state: getState(s) }));
  R('GET', '/api/info', ({ ws }) => ({ ok: true, versi: VERSI, mesin: s.engine, dataDir: ws.dir, dbFile: ws.file, backupDir: ws.backupDir, peringatan: ws.warning, cadangan: listBackups(ws.backupDir).slice(0, 10).map(({ nama, ukuran, waktu }) => ({ nama, ukuran, waktu })) }));
  R('POST', '/api/backup', ({ ws }) => ({ ok: true, file: backupNow(s, ws.backupDir, 'manual') }));

  R('PUT', '/api/pengaturan', ({ body: b }) => {
    const tahun = cleanName(b.tahun, 'Tahun ajaran', 20), semester = cleanName(b.semester, 'Semester', 20);
    const kkm = numRange(b.kkm, 'KKM', 0, 100);
    const bb = b.bobot || {};
    const bobot = Object.fromEntries(['fm', 'sm', 'st', 'sa'].map((k) => [k, numRange(bb[k], 'Bobot', 0, 100)]));
    const poin = b.poin === undefined ? null : Object.fromEntries(['H', 'S', 'I', 'A', 'B'].map((k) => [k, numRange(b.poin && b.poin[k], 'Poin pengurangan', 0, 100)]));
    s.tx(() => {
      const set = (k, v) => s.run('INSERT INTO pengaturan(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));
      set('tahun', tahun); set('semester', semester); set('kkm', kkm);
      Object.entries(bobot).forEach(([k, v]) => set('bobot_' + k, v));
      if (poin) Object.entries(poin).forEach(([k, v]) => set('poin_' + k.toLowerCase(), v));
    });
    return withState();
  });

  R('POST', '/api/kelas', ({ body: b }) => {
    const nama = cleanName(b.nama, 'Nama kelas');
    const id = s.tx(() => {
      if (s.get('SELECT 1 AS x FROM kelas WHERE nama=?', nama)) bad(`Kelas "${nama}" sudah ada`, 409);
      const i = newId(); s.run('INSERT INTO kelas(id,nama) VALUES(?,?)', i, nama); return i;
    });
    return withState({ id });
  });
  R('DELETE', '/api/kelas/:id', ({ params }) => {
    s.tx(() => { if (!s.run('DELETE FROM kelas WHERE id=?', params.id).changes) bad('Kelas tidak ditemukan', 404); });
    return withState();
  });

  R('POST', '/api/mapel', ({ body: b }) => {
    const nama = cleanName(b.nama, 'Nama mapel');
    const id = s.tx(() => {
      if (s.get('SELECT 1 AS x FROM mapel WHERE nama=?', nama)) bad(`Mapel "${nama}" sudah ada`, 409);
      const i = newId(); s.run('INSERT INTO mapel(id,nama) VALUES(?,?)', i, nama); return i;
    });
    return withState({ id });
  });
  // KKM per mata pelajaran (kosong atau null = memakai KKM umum). Mapel kejuruan dan umum boleh berbeda KKM.
  R('PUT', '/api/mapel/:id/kkm', ({ params, body: b }) => {
    const kosong = b.kkm === null || b.kkm === undefined || String(b.kkm).trim() === '';
    const kkm = kosong ? null : Math.round(numRange(b.kkm, 'KKM mapel', 0, 100));
    s.tx(() => { if (!s.run('UPDATE mapel SET kkm=? WHERE id=?', kkm, params.id).changes) bad('Mapel tidak ditemukan', 404); });
    return withState();
  });
  R('DELETE', '/api/mapel/:id', ({ params }) => {
    s.tx(() => { if (!s.run('DELETE FROM mapel WHERE id=?', params.id).changes) bad('Mapel tidak ditemukan', 404); });
    return withState();
  });

  R('POST', '/api/ajar', ({ body: b }) => {
    const id = s.tx(() => {
      const k = mustId(b.kelas, 'Kelas'), m = mustId(b.mapel, 'Mapel');
      if (!s.get('SELECT 1 AS x FROM kelas WHERE id=?', k)) bad('Kelas tidak ditemukan', 404);
      if (!s.get('SELECT 1 AS x FROM mapel WHERE id=?', m)) bad('Mapel tidak ditemukan', 404);
      if (s.get('SELECT 1 AS x FROM ajar WHERE kelas_id=? AND mapel_id=?', k, m)) bad('Kelas dan mapel itu sudah ada di daftar kelas ajar', 409);
      const i = newId(); s.run('INSERT INTO ajar(id,kelas_id,mapel_id) VALUES(?,?,?)', i, k, m); return i;
    });
    return withState({ id });
  });
  R('PUT', '/api/ajar/:id', ({ params, body: b }) => {
    if (typeof b.done !== 'boolean') bad('Status tidak valid');
    s.tx(() => { if (!s.run('UPDATE ajar SET done=? WHERE id=?', b.done ? 1 : 0, params.id).changes) bad('Kelas ajar tidak ditemukan', 404); });
    return withState();
  });
  R('DELETE', '/api/ajar/:id', ({ params }) => {
    s.tx(() => { if (!s.run('DELETE FROM ajar WHERE id=?', params.id).changes) bad('Kelas ajar tidak ditemukan', 404); });
    return withState();
  });

  R('POST', '/api/cp', ({ body: b }) => {
    const id = s.tx(() => {
      const mid = mustId(b.mapel, 'Mapel');
      if (!s.get('SELECT 1 AS x FROM mapel WHERE id=?', mid)) bad('Mapel tidak ditemukan', 404);
      const nama = cleanName(b.nama, 'Nama TP', 200);
      const smt = b.smt === undefined ? 1 : cekSmt(b.smt);
      const ta = b.ta === undefined ? Number(defaultTahun().tahun.slice(0, 4)) : cekTa(b.ta);
      const tingkat = b.tingkat === undefined ? 0 : cekTingkat(b.tingkat);
      const n = s.get('SELECT COUNT(*) AS n FROM cp WHERE mapel_id=? AND ta=? AND smt IN (0,?) AND tingkat=?', mid, ta, smt, tingkat).n;
      let kode = b.kode ? cleanName(b.kode, 'Kode TP', 30) : '';
      if (!kode) {
        // Kode tidak boleh sama dengan TP lain yang tampil bersamaan: TP "semua kelas" dibandingkan dengan semua tingkat, TP satu kelas dengan TP kelasnya sendiri dan TP "semua kelas".
        const kodes = new Set(s.all('SELECT kode FROM cp WHERE mapel_id=? AND ta=? AND smt IN (0,?) AND (?=0 OR tingkat IN (0,?))', mid, ta, smt, tingkat, tingkat).map((r) => r.kode));
        let i = n + 1; while (kodes.has('TP-' + i)) i++;
        kode = 'TP-' + i;
      }
      const i = newId();
      s.run('INSERT INTO cp(id,mapel_id,kode,nama,smt,ta,tingkat) VALUES(?,?,?,?,?,?,?)', i, mid, kode, nama, smt, ta, tingkat);
      return i;
    });
    return withState({ id });
  });
  // Menyalin TP dari periode lain; TP asal tidak diubah, nama yang sudah ada di tujuan dilewati.
  R('POST', '/api/cp/salin', ({ body: b }) => {
    const jumlah = s.tx(() => {
      const mid = mustId(b.mapel, 'Mapel'), dariTa = cekTa(b.dariTa), keTa = cekTa(b.keTa), dariSmt = cekSmt(b.dariSmt), keSmt = cekSmt(b.keSmt);
      const ada = new Set(s.all('SELECT nama,tingkat FROM cp WHERE mapel_id=? AND ta=? AND smt IN (0,?)', mid, keTa, keSmt).map((r) => r.tingkat + '|' + r.nama.toLowerCase()));
      let n = 0;
      for (const c of s.all('SELECT * FROM cp WHERE mapel_id=? AND ta=? AND smt IN (0,?) ORDER BY rowid', mid, dariTa, dariSmt)) {
        const kunci = c.tingkat + '|' + c.nama.toLowerCase();
        if (ada.has(kunci)) continue;
        s.run('INSERT INTO cp(id,mapel_id,kode,nama,isi,ok,kurang,smt,ta,tingkat) VALUES(?,?,?,?,?,?,?,?,?,?)', newId(), mid, c.kode, c.nama, c.isi, c.ok, c.kurang, keSmt, keTa, c.tingkat);
        ada.add(kunci); n++;
      }
      return n;
    });
    return withState({ jumlah });
  });
  R('PUT', '/api/cp/:id', ({ params, body: b }) => {
    s.tx(() => {
      const c = s.get('SELECT * FROM cp WHERE id=?', params.id);
      if (!c) bad('TP tidak ditemukan', 404);
      const v = {
        kode: b.kode !== undefined ? cleanText(b.kode, 'Kode TP', 30) : c.kode,
        nama: b.nama !== undefined ? cleanName(b.nama, 'Nama TP', 200) : c.nama,
        isi: b.isi !== undefined ? cleanText(b.isi, 'Isi TP') : c.isi,
        ok: b.ok !== undefined ? cleanText(b.ok, 'Deskripsi tercapai') : c.ok,
        kurang: b.kurang !== undefined ? cleanText(b.kurang, 'Deskripsi perlu ditingkatkan') : c.kurang,
        smt: b.smt !== undefined ? cekSmt(b.smt) : c.smt,
        tingkat: b.tingkat !== undefined ? cekTingkat(b.tingkat) : c.tingkat,
      };
      s.run('UPDATE cp SET kode=?,nama=?,isi=?,ok=?,kurang=?,smt=?,tingkat=? WHERE id=?', v.kode, v.nama, v.isi, v.ok, v.kurang, v.smt, v.tingkat, params.id);
    });
    return withState();
  });
  R('DELETE', '/api/cp/:id', ({ params }) => {
    s.tx(() => { if (!s.run('DELETE FROM cp WHERE id=?', params.id).changes) bad('TP tidak ditemukan', 404); });
    return withState();
  });

  // ===== wali kelas =====
  const cekSmtWali = (v) => ([1, 2].includes(v) ? v : bad('Semester tidak valid'));
  R('PUT', '/api/wali', ({ body: b }) => {
    s.tx(() => {
      const ta = cekTa(b.ta);
      if (b.kelas == null || b.kelas === '') s.run('DELETE FROM wali_kelas WHERE ta=?', ta);
      else {
        mustId(b.kelas, 'Kelas');
        if (!s.get('SELECT 1 AS x FROM kelas WHERE id=?', b.kelas)) bad('Kelas tidak ditemukan', 404);
        s.run('INSERT OR REPLACE INTO wali_kelas(ta,kelas_id) VALUES(?,?)', ta, b.kelas);
      }
    });
    return withState();
  });
  R('PUT', '/api/wali-rekap', ({ body: b }) => {
    s.tx(() => {
      const ta = cekTa(b.ta), smt = cekSmtWali(b.smt);
      if (!Array.isArray(b.rows) || b.rows.length > 2000) bad('Data wali kelas tidak valid');
      for (const r of b.rows) {
        if (!r || typeof r !== 'object' || !s.get('SELECT 1 AS x FROM siswa WHERE id=?', r.siswa)) bad('Siswa tidak ditemukan', 404);
        const lama = s.get('SELECT s,i,a,langgar,bolos,catatan FROM wali_rekap WHERE siswa_id=? AND ta=? AND smt=?', r.siswa, ta, smt) || { s: 0, i: 0, a: 0, langgar: 0, bolos: 0, catatan: '' };
        const angka = (v, dflt) => {
          if (v === undefined) return dflt;
          const n = v === '' || v === null ? 0 : Number(v);
          if (!Number.isInteger(n) || n < 0 || n > 999) bad('Jumlah ketidakhadiran harus bilangan bulat 0 sampai 999');
          return n;
        };
        const v = { s: angka(r.S, lama.s), i: angka(r.I, lama.i), a: angka(r.A, lama.a), p: angka(r.P, lama.langgar), b: angka(r.B, lama.bolos), catatan: r.catatan === undefined ? lama.catatan : String(r.catatan ?? '').trim().slice(0, 1000) };
        if (!v.s && !v.i && !v.a && !v.p && !v.b && !v.catatan) s.run('DELETE FROM wali_rekap WHERE siswa_id=? AND ta=? AND smt=?', r.siswa, ta, smt);
        else s.run('INSERT OR REPLACE INTO wali_rekap(siswa_id,ta,smt,s,i,a,langgar,bolos,catatan) VALUES(?,?,?,?,?,?,?,?,?)', r.siswa, ta, smt, v.s, v.i, v.a, v.p, v.b, v.catatan);
      }
    });
    return withState();
  });
  // Nilai mata pelajaran untuk wali kelas: daftar mapel kelas (termasuk mapel guru lain), nilai manual, dan pilihan mapel yang dirata-ratakan.
  const wmAda = (id) => s.get('SELECT id,kelas_id,ta,nama,kkm,ajar_id,pakai FROM wali_mapel WHERE id=?', mustId(id, 'Mata pelajaran')) || bad('Mata pelajaran kelas tidak ditemukan', 404);
  const cekKkmW = (v) => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 100 ? n : bad('KKM harus bilangan bulat 0 sampai 100'); };
  R('POST', '/api/wali-mapel/sinkron', ({ body: b }) => {
    s.tx(() => {
      const ta = cekTa(b.ta), kid = mustId(b.kelas, 'Kelas');
      if (!s.get('SELECT 1 AS x FROM kelas WHERE id=?', kid)) bad('Kelas tidak ditemukan', 404);
      for (const a of s.all('SELECT a.id,m.nama FROM ajar a JOIN mapel m ON m.id=a.mapel_id WHERE a.kelas_id=? ORDER BY a.rowid', kid)) {
        if (s.get('SELECT 1 AS x FROM wali_mapel WHERE ajar_id=? AND ta=?', a.id, ta)) continue;
        const sama = s.get('SELECT id FROM wali_mapel WHERE kelas_id=? AND ta=? AND nama=? AND ajar_id IS NULL', kid, ta, a.nama);
        if (sama) s.run('UPDATE wali_mapel SET ajar_id=? WHERE id=?', a.id, sama.id);
        else if (!s.get('SELECT 1 AS x FROM wali_mapel WHERE kelas_id=? AND ta=? AND nama=?', kid, ta, a.nama)) s.run('INSERT INTO wali_mapel(id,kelas_id,ta,nama,kkm,ajar_id,pakai) VALUES(?,?,?,?,NULL,?,1)', newId(), kid, ta, a.nama, a.id);
      }
    });
    return withState();
  });
  R('POST', '/api/wali-mapel', ({ body: b }) => {
    const id = newId();
    s.tx(() => {
      const ta = cekTa(b.ta), kid = mustId(b.kelas, 'Kelas');
      if (!s.get('SELECT 1 AS x FROM kelas WHERE id=?', kid)) bad('Kelas tidak ditemukan', 404);
      const nama = cleanName(b.nama, 'Nama mata pelajaran');
      if (s.get('SELECT 1 AS x FROM wali_mapel WHERE kelas_id=? AND ta=? AND nama=?', kid, ta, nama)) bad('Mata pelajaran itu sudah ada di daftar kelas ini', 409);
      if (s.get('SELECT COUNT(*) AS n FROM wali_mapel WHERE kelas_id=? AND ta=?', kid, ta).n >= 40) bad('Maksimal 40 mata pelajaran per kelas');
      s.run('INSERT INTO wali_mapel(id,kelas_id,ta,nama,kkm,ajar_id,pakai) VALUES(?,?,?,?,?,NULL,1)', id, kid, ta, nama, cekKkmW(b.kkm));
    });
    return withState({ id });
  });
  R('PUT', '/api/wali-mapel/:id', ({ params, body: b }) => {
    s.tx(() => {
      const w = wmAda(params.id);
      const nama = b.nama !== undefined && !w.ajar_id ? cleanName(b.nama, 'Nama mata pelajaran') : w.nama;
      if (nama.toLowerCase() !== w.nama.toLowerCase() && s.get('SELECT 1 AS x FROM wali_mapel WHERE kelas_id=? AND ta=? AND nama=? AND id<>?', w.kelas_id, w.ta, nama, w.id)) bad('Mata pelajaran itu sudah ada di daftar kelas ini', 409);
      s.run('UPDATE wali_mapel SET nama=?,kkm=?,pakai=? WHERE id=?', nama, b.kkm !== undefined ? cekKkmW(b.kkm) : w.kkm, b.pakai === undefined ? w.pakai : (b.pakai ? 1 : 0), w.id);
    });
    return withState();
  });
  R('DELETE', '/api/wali-mapel/:id', ({ params }) => {
    s.tx(() => {
      const w = wmAda(params.id);
      if (w.ajar_id) bad('Mapel yang Anda ajar tidak bisa dihapus dari daftar; hilangkan centang "Ikut rata-rata" agar tidak dihitung', 409);
      s.run('DELETE FROM wali_mapel WHERE id=?', w.id);
    });
    return withState();
  });
  R('PUT', '/api/wali-nilai', ({ body: b }) => {
    s.tx(() => {
      const smt = cekSmtWali(b.smt);
      if (!Array.isArray(b.rows) || b.rows.length > 5000) bad('Data nilai tidak valid');
      for (const r of b.rows) {
        if (!r || typeof r !== 'object') bad('Data nilai tidak valid');
        const w = wmAda(r.mapel), sw = s.get('SELECT kelas_id FROM siswa WHERE id=?', r.siswa);
        if (!sw) bad('Siswa tidak ditemukan', 404);
        if (r.nilai === null || r.nilai === '' || r.nilai === undefined) { s.run('DELETE FROM wali_nilai WHERE wmapel_id=? AND siswa_id=? AND smt=?', w.id, r.siswa, smt); continue; }
        const n = Number(r.nilai);
        if (!isFinite(n) || n < 0 || n > 100) bad('Nilai harus berupa angka 0 sampai 100');
        s.run('INSERT OR REPLACE INTO wali_nilai(wmapel_id,siswa_id,smt,nilai) VALUES(?,?,?,?)', w.id, r.siswa, smt, Math.round(n * 100) / 100);
      }
    });
    return withState();
  });
  // Kenaikan kelas: kelas lama dicatat di riwayat_kelas supaya nilai dan absensi tahun itu tetap utuh.
  R('POST', '/api/kenaikan', ({ body: b }) => {
    const hasil = s.tx(() => {
      const ta = cekTa(b.ta);
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 2000) bad('Data kenaikan kelas tidak valid');
      let lulus = null, n = 0;
      for (const it of b.items) {
        const sw = it && s.get('SELECT id,nama,kelas_id FROM siswa WHERE id=?', it.siswa);
        if (!sw) bad('Siswa tidak ditemukan', 404);
        if (it.aksi === 'tinggal') continue;
        if (s.get('SELECT 1 AS x FROM riwayat_kelas WHERE siswa_id=? AND ta>=?', sw.id, ta)) bad(`${sw.nama} sudah diproses pada tahun ajaran ini atau sesudahnya`, 409);
        let tujuan;
        if (it.aksi === 'lulus') {
          lulus = lulus || s.get('SELECT id FROM kelas WHERE nama=?', 'Lulus') || { id: (() => { const id = newId(); s.run('INSERT INTO kelas(id,nama) VALUES(?,?)', id, 'Lulus'); return id; })() };
          tujuan = lulus.id;
        } else if (it.aksi === 'naik') {
          mustId(it.kelas, 'Kelas tujuan');
          if (!s.get('SELECT 1 AS x FROM kelas WHERE id=?', it.kelas)) bad('Kelas tujuan tidak ditemukan', 404);
          tujuan = it.kelas;
        } else bad('Aksi kenaikan tidak dikenal');
        if (tujuan === sw.kelas_id) bad(`Kelas tujuan ${sw.nama} sama dengan kelas sekarang`);
        s.run('INSERT INTO riwayat_kelas(siswa_id,ta,kelas_id) VALUES(?,?,?)', sw.id, ta, sw.kelas_id);
        s.run('UPDATE siswa SET kelas_id=? WHERE id=?', tujuan, sw.id);
        n++;
      }
      return n;
    });
    return withState({ jumlah: hasil });
  });
  R('DELETE', '/api/kenaikan', ({ query }) => {
    s.tx(() => {
      const sid = mustId(query.get('siswa'), 'Siswa'), ta = cekTa(Number(query.get('ta')));
      const r = s.get('SELECT kelas_id FROM riwayat_kelas WHERE siswa_id=? AND ta=?', sid, ta);
      if (!r) bad('Riwayat kenaikan tidak ditemukan', 404);
      if (s.get('SELECT 1 AS x FROM riwayat_kelas WHERE siswa_id=? AND ta>?', sid, ta)) bad('Batalkan kenaikan tahun yang lebih baru terlebih dahulu', 409);
      s.run('UPDATE siswa SET kelas_id=? WHERE id=?', r.kelas_id, sid);
      s.run('DELETE FROM riwayat_kelas WHERE siswa_id=? AND ta=?', sid, ta);
    });
    return withState();
  });
  R('POST', '/api/siswa/import', ({ body: b }) => {
    if (!Array.isArray(b.rows)) bad('Daftar siswa tidak valid');
    if (b.rows.length > 5000) bad('Maksimal 5000 baris sekali impor');
    const res = s.tx(() => {
      let defKelas = null;
      if (b.kelas) { defKelas = s.get('SELECT id,nama FROM kelas WHERE id=?', String(b.kelas)); if (!defKelas) bad('Kelas tidak ditemukan', 404); }
      const out = { ditambah: 0, dilewati: [], kelasBaru: [], nisnPendek: 0 };
      b.rows.forEach((r, i) => {
        const baris = Number.isInteger(r && r.baris) ? r.baris : i + 1;
        const nama = softName(r && r.nama);
        const nisn = cleanNisn(r && r.nisn);
        const kn = softName(r && r.kelas);
        if (!nama) { if (nisn || kn) out.dilewati.push({ baris, nama: '', alasan: 'Nama kosong' }); return; }
        let kid;
        if (kn) {
          const k = s.get('SELECT id FROM kelas WHERE nama=?', kn);
          if (k) kid = k.id;
          else { kid = newId(); s.run('INSERT INTO kelas(id,nama) VALUES(?,?)', kid, kn); out.kelasBaru.push(kn); }
        } else if (defKelas) kid = defKelas.id;
        else { out.dilewati.push({ baris, nama, alasan: 'Kelas tidak ditentukan' }); return; }
        const dup = cariDuplikat(s, kid, nisn, nama);
        if (dup) { out.dilewati.push({ baris, nama, alasan: dup.pesan }); return; }
        s.run('INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES(?,?,?,?)', newId(), kid, nisn, nama);
        out.ditambah++;
        if (nisn && /^\d+$/.test(nisn) && nisn.length < 10) out.nisnPendek++;
      });
      return out;
    });
    return withState(res);
  });
  R('PUT', '/api/siswa/:id', ({ params, body: b }) => {
    s.tx(() => {
      const x = s.get('SELECT * FROM siswa WHERE id=?', params.id);
      if (!x) bad('Siswa tidak ditemukan', 404);
      const nama = cleanName(b.nama, 'Nama siswa'), nisn = cleanNisn(b.nisn);
      const dup = cariDuplikat(s, x.kelas_id, nisn, nama, x.id);
      if (dup) bad(dup.pesan, 409);
      s.run('UPDATE siswa SET nama=?,nisn=? WHERE id=?', nama, nisn, x.id);
    });
    return withState();
  });
  R('DELETE', '/api/siswa/:id', ({ params }) => {
    s.tx(() => { if (!s.run('DELETE FROM siswa WHERE id=?', params.id).changes) bad('Siswa tidak ditemukan', 404); });
    return withState();
  });

  R('POST', '/api/penilaian', ({ body: b }) => {
    const out = s.tx(() => {
      const uid = b.uid == null ? null : String(b.uid).slice(0, 64);
      if (uid) {
        const ex = s.get('SELECT id FROM penilaian WHERE uid=?', uid);
        if (ex) return { id: ex.id, duplikat: true };
      }
      const aj = ajarAda(s, b.aj);
      const p = parsePenilaian(s, b, aj);
      const id = newId();
      s.run('INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES(?,?,?,?,?)', id, uid, aj.id, p.tgl, p.jenis);
      tulisIsiPenilaian(s, id, p);
      s.run('UPDATE ajar SET done=0 WHERE id=?', aj.id);
      return { id, duplikat: false };
    });
    return withState(out);
  });
  R('PUT', '/api/penilaian/:id', ({ params, body: b }) => {
    s.tx(() => {
      const ex = s.get('SELECT id,ajar_id FROM penilaian WHERE id=?', params.id);
      if (!ex) bad('Penilaian tidak ditemukan', 404);
      const aj = ajarAda(s, ex.ajar_id);
      const p = parsePenilaian(s, b, aj);
      s.run('UPDATE penilaian SET tgl=?,jenis=? WHERE id=?', p.tgl, p.jenis, ex.id);
      s.run('DELETE FROM penilaian_cp WHERE penilaian_id=?', ex.id);
      s.run('DELETE FROM nilai WHERE penilaian_id=?', ex.id);
      tulisIsiPenilaian(s, ex.id, p);
      s.run('UPDATE ajar SET done=0 WHERE id=?', aj.id);
    });
    return withState();
  });
  R('DELETE', '/api/penilaian/:id', ({ params }) => {
    s.tx(() => {
      const ex = s.get('SELECT ajar_id FROM penilaian WHERE id=?', params.id);
      if (!ex) bad('Penilaian tidak ditemukan', 404);
      s.run('DELETE FROM penilaian WHERE id=?', params.id);
      s.run('UPDATE ajar SET done=0 WHERE id=?', ex.ajar_id);
    });
    return withState();
  });

  R('PUT', '/api/absensi', ({ body: b }) => {
    s.tx(() => {
      const aj = ajarAda(s, b.aj), tgl = validDate(b.tgl);
      if (!b.status || typeof b.status !== 'object' || Array.isArray(b.status)) bad('Data absensi tidak valid');
      const entries = Object.entries(b.status);
      if (!entries.length) bad('Data absensi kosong');
      if (entries.length > 2000) bad('Terlalu banyak data absensi');
      const sis = new Set(s.all('SELECT id FROM siswa WHERE kelas_id=?', aj.kelas_id).map((r) => r.id));
      for (const [sid, st] of entries) {
        if (!sis.has(sid)) bad('Ada siswa yang bukan anggota kelas ini');
        if (!STATUS.includes(st)) bad('Status kehadiran tidak valid');
      }
      for (const [sid, st] of entries) {
        s.run('INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES(?,?,?,?) ON CONFLICT(ajar_id,tgl,siswa_id) DO UPDATE SET status=excluded.status', aj.id, tgl, sid, st);
      }
      s.run('UPDATE ajar SET done=0 WHERE id=?', aj.id);
    });
    return withState();
  });
  R('PUT', '/api/absen-manual', ({ body: b }) => {
    s.tx(() => {
      const aj = ajarAda(s, b.aj);
      if (!Array.isArray(b.rows)) bad('Data kehadiran manual tidak valid');
      if (b.rows.length > 2000) bad('Terlalu banyak data');
      const sis = new Set(s.all('SELECT id FROM siswa WHERE kelas_id=?', aj.kelas_id).map((r) => r.id));
      const rows = b.rows.map((r) => {
        if (!r || typeof r !== 'object' || !sis.has(r.siswa)) bad('Ada siswa yang bukan anggota kelas ini');
        const v = ['H', 'S', 'I', 'A', 'B'].map((k) => {
          const n = r[k] === '' || r[k] == null ? 0 : Number(r[k]);
          if (!Number.isInteger(n) || n < 0 || n > 999) bad('Jumlah kehadiran harus bilangan bulat 0 sampai 999');
          return n;
        });
        return [r.siswa, v];
      });
      for (const [sid, v] of rows) {
        if (v.every((n) => n === 0)) s.run('DELETE FROM absensi_manual WHERE ajar_id=? AND siswa_id=?', aj.id, sid);
        else s.run('INSERT OR REPLACE INTO absensi_manual(ajar_id,siswa_id,h,s,i,a,b) VALUES(?,?,?,?,?,?,?)', aj.id, sid, ...v);
      }
      s.run('UPDATE ajar SET done=0 WHERE id=?', aj.id);
    });
    return withState();
  });
  R('DELETE', '/api/absensi', ({ query }) => {
    s.tx(() => {
      const aj = ajarAda(s, query.get('aj')), tgl = validDate(query.get('tgl'));
      s.run('DELETE FROM absensi WHERE ajar_id=? AND tgl=?', aj.id, tgl);
      s.run('UPDATE ajar SET done=0 WHERE id=?', aj.id);
    });
    return withState();
  });

  R('POST', '/api/restore', ({ body: b, ws }) => {
    const file = backupNow(s, ws.backupDir, 'pra-pemulihan');
    const res = s.tx(() => importState(s, b.state));
    return withState({ ...res, cadangan: file });
  });
  R('POST', '/api/reset', ({ body: b, ws }) => {
    if (b.konfirmasi !== 'HAPUS') bad('Konfirmasi tidak sesuai');
    const file = backupNow(s, ws.backupDir, 'pra-hapus');
    s.tx(() => wipe(s));
    return withState({ cadangan: file });
  });
  R('POST', '/api/demo', () => {
    s.tx(() => {
      if (s.get('SELECT COUNT(*) AS n FROM kelas').n || s.get('SELECT COUNT(*) AS n FROM mapel').n) bad('Data contoh hanya bisa dimuat saat database masih kosong', 409);
      importState(s, demoState());
    });
    return withState();
  });

  /* ---------- HTTP ---------- */
  const allowedHost = (h) => !!h && [`127.0.0.1:${port}`, `localhost:${port}`].includes(h.toLowerCase());
  const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const baseHeaders = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP, 'Cache-Control': 'no-store' };
  const sendJson = (res, status, obj, cookies = []) => {
    const body = JSON.stringify(obj);
    const h = { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) };
    if (cookies.length) h['Set-Cookie'] = cookies;
    res.writeHead(status, h);
    res.end(body);
  };
  // Hanya rute ini yang boleh diakses tanpa masuk; semua rute data lain wajib punya sesi.
  const PUBLIK = new Set(['GET /api/ping', 'GET /api/publik', 'POST /api/login', 'POST /api/daftar', 'POST /api/logout', 'POST /api/pulihkan',
    'POST /api/google/mulai', 'GET /api/google/callback', 'GET /api/google/tunggu', 'POST /api/google/batal', 'POST /api/google/lanjut']);
  // Rute akun lokal selalu memakai database lokal, walau ada sesi Google yang sedang terbuka.
  const LOKAL = new Set(['POST /api/login', 'POST /api/daftar', 'POST /api/pulihkan']);
  const TANPA_SINKRON = /^\/api\/(google|sync|logout|login|daftar|pulihkan|ping|publik)/;
  const sendHtml = (res, html) => {
    const body = Buffer.from(html, 'utf8');
    res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 25 * 1024 * 1024) { reject(new HttpError(413, 'Data terlalu besar')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!size) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(new HttpError(400, 'Format data tidak valid')); }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (!opts.allowAnyHost && !allowedHost(req.headers.host)) bad('Host tidak diizinkan', 403);
      const url = new URL(req.url, 'http://local');
      if (url.pathname.startsWith('/api/')) {
        const origin = req.headers.origin;
        if (origin && !opts.allowAnyHost && !allowedHost(origin.replace(/^https?:\/\//, ''))) bad('Origin tidak diizinkan', 403);
        if (req.method !== 'GET' && req.headers['x-pgm'] !== '1') bad('Permintaan tidak sah', 403);
        const route = routes.map((r) => ({ r, m: r.re.exec(url.pathname) })).find((x) => x.m && x.r.m === req.method);
        if (!route) bad('Alamat tidak ditemukan', 404);
        const kunciRute = req.method + ' ' + url.pathname, se = sesiDari(req);
        if (!PUBLIK.has(kunciRute) && !se) {
          return sendJson(res, 401, { ok: false, perluLogin: true, error: 'Sesi berakhir. Silakan masuk kembali.' });
        }
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
        const ctx = { cookies: [] };
        const ws = se && !LOKAL.has(kunciRute) ? se.ws : legacy;
        let out;
        try {
          s = ws.store; // database untuk permintaan ini (pengatur rute berjalan sinkron sampai pemanggilan await pertama)
          out = await route.r.h({ params: { ...route.m.groups }, query: url.searchParams, body, req, ctx, ws });
          if (req.method !== 'GET' && ws.jenis === 'google' && !TANPA_SINKRON.test(url.pathname)) ws.sync.jadwalkan();
        }
        catch (e) {
          if (e instanceof HttpError) throw e;
          if (/constraint|UNIQUE|FOREIGN KEY|CHECK/i.test(String(e.message))) { logErr(e); throw new HttpError(409, 'Data bertabrakan dengan data yang sudah ada, perubahan dibatalkan'); }
          throw e;
        }
        if (out && typeof out.__html === 'string') return sendHtml(res, out.__html);
        return sendJson(res, 200, out, ctx.cookies);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') bad('Metode tidak didukung', 405);
      s = legacy.store; // halaman awal memakai tema database lokal
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const abs = path.resolve(staticDir, '.' + rel);
      if (!abs.startsWith(path.resolve(staticDir) + path.sep)) bad('Tidak ditemukan', 404);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) bad('Tidak ditemukan', 404);
      let buf = fs.readFileSync(abs);
      // Sisipkan tema tersimpan ke halaman utama sebelum dikirim, agar tampil benar sejak
      // awal (tanpa kedip tema bawaan).
      if (rel === '/index.html') {
        const awal = JSON.stringify(temaTersimpan()).replace(/</g, '\\u003c');
        buf = Buffer.from(buf.toString('utf8').replace('/*TEMA_AWAL*/null', () => awal), 'utf8');
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) logErr(e);
      try { sendJson(res, status, { ok: false, error: status === 500 ? 'Terjadi kesalahan di server. Data tidak berubah.' : e.message }); } catch { /* koneksi putus */ }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, opts.host || '127.0.0.1', () => {
      port = server.address().port;
      resolve({
        port, url: `http://127.0.0.1:${port}`, dataDir, dbFile, backupDir, engine: s.engine, warning,
        backupNow: (reason = 'manual') => backupNow(s, backupDir, reason),
        close: async () => {
          if (closed) return;
          closed = true; clearInterval(timer);
          for (const w of [...ruang.values()]) { try { await w.sync.tutup(6000); } catch { /* data tetap aman di lokal */ } } // kirim perubahan terakhir ke Drive
          await new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
          for (const w of ruang.values()) { try { w.store.close(); } catch { /* sudah tertutup */ } }
          legacy.store.close();
        },
      });
    });
  });
}

module.exports = { start, importState, getState };

if (require.main === module) {
  const port = Number(process.env.PORT || 3210);
  start({ port }).then((srv) => {
    console.log(`Pilar Guru berjalan di ${srv.url}`);
    console.log(`Database: ${srv.dbFile} (${srv.engine})`);
    if (srv.warning) console.warn('PERINGATAN: ' + srv.warning);
    const stop = () => srv.close().then(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  }).catch((e) => { console.error('Gagal memulai server:', e.message); process.exit(1); });
}
