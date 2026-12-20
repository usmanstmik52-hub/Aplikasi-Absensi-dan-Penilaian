'use strict';
/*
 * Penggabungan data antar perangkat (3 arah: dasar, lokal, jauh).
 * - Data dibaca per baris dari semua tabel, lalu dibandingkan dengan salinan terakhir yang sudah sinkron (dasar).
 * - Baris yang hanya berubah di satu sisi diambil dari sisi itu. Baris yang dihapus di satu sisi dan tidak diubah di sisi lain ikut terhapus.
 * - Bila kedua sisi mengubah baris yang sama: data perangkat ini (lokal) dipakai. Bila satu sisi menghapus dan sisi lain mengubah, perubahan dipertahankan.
 * - Setelah itu data ganda (kelas, mapel, kelas ajar, NISN, uid penilaian yang sama tapi id berbeda) digabung, dan baris yatim dibuang.
 */
const crypto = require('node:crypto');

const SEP = '\u0001';
const TABEL = [
  { t: 'kelas', pk: ['id'] },
  { t: 'mapel', pk: ['id'] },
  { t: 'cp', pk: ['id'], fk: { mapel_id: 'mapel' } },
  { t: 'siswa', pk: ['id'], fk: { kelas_id: 'kelas' } },
  { t: 'ajar', pk: ['id'], fk: { kelas_id: 'kelas', mapel_id: 'mapel' } },
  { t: 'penilaian', pk: ['id'], fk: { ajar_id: 'ajar' } },
  { t: 'penilaian_cp', pk: ['penilaian_id', 'cp_id'], fk: { penilaian_id: 'penilaian', cp_id: 'cp' } },
  { t: 'nilai', pk: ['penilaian_id', 'siswa_id'], fk: { penilaian_id: 'penilaian', siswa_id: 'siswa' } },
  { t: 'absensi', pk: ['ajar_id', 'tgl', 'siswa_id'], fk: { ajar_id: 'ajar', siswa_id: 'siswa' } },
  { t: 'absensi_manual', pk: ['ajar_id', 'siswa_id'], fk: { ajar_id: 'ajar', siswa_id: 'siswa' } },
  { t: 'wali_kelas', pk: ['ta'], fk: { kelas_id: 'kelas' } },
  { t: 'wali_rekap', pk: ['siswa_id', 'ta', 'smt'], fk: { siswa_id: 'siswa' } },
  { t: 'wali_mapel', pk: ['id'], fk: { kelas_id: 'kelas' }, fkNull: { ajar_id: 'ajar' } },
  { t: 'wali_nilai', pk: ['wmapel_id', 'siswa_id', 'smt'], fk: { wmapel_id: 'wali_mapel', siswa_id: 'siswa' } },
  { t: 'riwayat_kelas', pk: ['siswa_id', 'ta'], fk: { siswa_id: 'siswa', kelas_id: 'kelas' } },
  { t: 'pengaturan', pk: ['k'] },
];

const kunci = (sp, r) => sp.pk.map((c) => String(r[c])).join(SEP);
const sigRow = (r) => JSON.stringify(Object.keys(r).sort().map((c) => [c, r[c]]));
const urut = (m) => [...m.keys()].sort();

function petaKosong() { return Object.fromEntries(TABEL.map((sp) => [sp.t, new Map()])); }

// Membaca seluruh isi database menjadi { tabel: Map(kunci -> {r: baris, s: tanda}) }.
// Kunci "auth_*" di pengaturan (kata sandi lokal) tidak pernah ikut disinkronkan.
function bacaPeta(store) {
  const P = {};
  for (const sp of TABEL) {
    const sql = sp.t === 'pengaturan' ? "SELECT * FROM pengaturan WHERE k NOT LIKE 'auth\\_%' ESCAPE '\\'" : `SELECT * FROM ${sp.t}`;
    const m = new Map();
    for (const r0 of store.all(sql)) { const r = { ...r0 }; m.set(kunci(sp, r), { r, s: sigRow(r) }); }
    P[sp.t] = m;
  }
  return P;
}

function hashPeta(P) {
  const h = crypto.createHash('sha256');
  for (const sp of TABEL) {
    h.update(sp.t + '\n');
    for (const k of urut(P[sp.t])) h.update(k + '\u0002' + P[sp.t].get(k).s + '\n');
  }
  return h.digest('hex');
}

// jauhMenang: dipakai saat perangkat baru pertama kali terhubung (belum ada dasar), supaya pengaturan bawaan tidak menimpa data di Drive.
function gabung(B, L, R, { jauhMenang = false } = {}) {
  const M = {}; let konflik = 0;
  for (const sp of TABEL) {
    const b = B[sp.t] || new Map(), l = L[sp.t], r = R[sp.t], out = new Map();
    const semua = new Set([...b.keys(), ...l.keys(), ...r.keys()]);
    for (const k of semua) {
      const sb = b.has(k) ? b.get(k).s : null, sl = l.has(k) ? l.get(k).s : null, sr = r.has(k) ? r.get(k).s : null;
      let pilih;
      if (sl === sr) pilih = l.get(k);
      else if (sl === sb) pilih = r.get(k);
      else if (sr === sb) pilih = l.get(k);
      else {
        konflik++;
        const x = jauhMenang ? [r, l] : [l, r];
        pilih = x[0].has(k) ? x[0].get(k) : x[1].get(k);
      }
      if (pilih) out.set(k, pilih);
    }
    M[sp.t] = out;
  }
  return { M, konflik };
}

// Menggabungkan data ganda dan membuang baris yatim. Mengubah M di tempat.
function rapikan(M) {
  let digabung = 0, dibuang = 0;
  const ganti = (induk, peta) => {
    if (!peta.size) return;
    for (const sp of TABEL) {
      const kolom = Object.entries({ ...(sp.fk || {}), ...(sp.fkNull || {}) }).filter(([, p]) => p === induk).map(([c]) => c);
      if (!kolom.length) continue;
      const baru = new Map();
      for (const k of urut(M[sp.t])) {
        const e = M[sp.t].get(k);
        let r = e.r, ubah = false;
        for (const c of kolom) if (peta.has(r[c])) { if (!ubah) { r = { ...r }; ubah = true; } r[c] = peta.get(r[c]); }
        const k2 = ubah ? kunci(sp, r) : k;
        if (baru.has(k2)) { dibuang++; continue; }
        baru.set(k2, ubah ? { r, s: sigRow(r) } : e);
      }
      M[sp.t] = baru;
    }
  };
  // kelompok(r) -> string | null. Pemenang = id terkecil, supaya semua perangkat memilih yang sama.
  const unik = (t, kelompok, diganti = true) => {
    const peta = new Map(), pegang = new Map();
    for (const k of urut(M[t])) {
      const r = M[t].get(k).r, g = kelompok(r);
      if (g == null) continue;
      if (!pegang.has(g)) pegang.set(g, r.id);
      else { peta.set(r.id, pegang.get(g)); M[t].delete(k); digabung++; }
    }
    if (diganti) ganti(t, peta);
  };
  unik('kelas', (r) => String(r.nama).toLowerCase());
  unik('mapel', (r) => String(r.nama).toLowerCase());
  unik('ajar', (r) => r.kelas_id + SEP + r.mapel_id);
  unik('wali_mapel', (r) => r.kelas_id + SEP + r.ta + SEP + String(r.nama).toLowerCase());
  unik('siswa', (r) => (r.nisn ? String(r.nisn) : null));
  unik('penilaian', (r) => (r.uid ? String(r.uid) : null), false);
  // Kolom induk yang boleh kosong (mis. mapel wali kelas yang tidak terhubung ke mapel ajar): bila induknya hilang, diputus, bukan dibuang.
  for (const sp of TABEL) {
    for (const [c, p] of Object.entries(sp.fkNull || {})) {
      for (const [k, e] of [...M[sp.t]]) {
        const v = e.r[c];
        if (v != null && !M[p].has(String(v))) { const r = { ...e.r, [c]: null }; M[sp.t].set(k, { r, s: sigRow(r) }); }
      }
    }
  }
  for (const sp of TABEL) {
    if (!sp.fk) continue;
    for (const [k, e] of [...M[sp.t]]) {
      if (Object.entries(sp.fk).some(([c, p]) => !M[p].has(String(e.r[c])))) { M[sp.t].delete(k); dibuang++; }
    }
  }
  return { digabung, dibuang };
}

// Menulis hasil gabungan ke database yang sedang dipakai. Semua dalam satu transaksi; gagal = dibatalkan seluruhnya.
function terapkan(store, M, L) {
  let n = 0;
  store.db.exec('PRAGMA foreign_keys=OFF');
  try {
    store.tx(() => {
      for (const sp of [...TABEL].reverse()) {
        for (const [k, e] of L[sp.t]) {
          if (M[sp.t].has(k)) continue;
          store.run(`DELETE FROM ${sp.t} WHERE ${sp.pk.map((c) => c + '=?').join(' AND ')}`, ...sp.pk.map((c) => e.r[c]));
          n++;
        }
      }
      for (const sp of TABEL) {
        for (const [k, e] of M[sp.t]) {
          const l = L[sp.t].get(k);
          if (l && l.s === e.s) continue;
          const kol = Object.keys(e.r), non = kol.filter((c) => !sp.pk.includes(c));
          store.run(`INSERT INTO ${sp.t}(${kol.join(',')}) VALUES(${kol.map(() => '?').join(',')}) ON CONFLICT(${sp.pk.join(',')}) DO ${non.length ? 'UPDATE SET ' + non.map((c) => `${c}=excluded.${c}`).join(',') : 'NOTHING'}`, ...kol.map((c) => e.r[c]));
          n++;
        }
      }
      if (store.all('PRAGMA foreign_key_check').length) throw new Error('Penggabungan menghasilkan data yang tidak konsisten, dibatalkan');
    });
  } finally { store.db.exec('PRAGMA foreign_keys=ON'); }
  return n;
}

module.exports = { TABEL, petaKosong, bacaPeta, hashPeta, gabung, rapikan, terapkan };
