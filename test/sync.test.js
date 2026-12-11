'use strict';
/* Menguji sinkronisasi dua perangkat lewat Google Drive tiruan (tanpa jaringan). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../db');
const { SyncAkun } = require('../sync');
const { GoogleError } = require('../google');
const M = require('../merge');

class DriveTiruan {
  constructor() { this.file = null; this.mati = false; this.n = 0; }
  async cari() { if (this.mati) throw new GoogleError('offline', 'offline'); return this.file ? { id: 'f1', hash: this.file.p.h || null, skema: Number(this.file.p.skema || 0) } : null; }
  async unduh() { return Buffer.from(this.file.isi); }
  async unggah(_t, id, isi, p) { this.n++; this.file = { isi: Buffer.from(isi), p }; return 'f1'; }
}
const perangkat = (drive, nama) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-sy-' + nama + '-'));
  const { store } = openStore(dir);
  const sy = new SyncAkun({ store, dir, drive, tokenFn: async () => 't', perangkat: nama });
  return { s: store, sy, dir };
};
const n = (s, t) => s.get(`SELECT COUNT(*) n FROM ${t}`).n;
const isi = (s) => {
  s.run("INSERT INTO kelas(id,nama) VALUES('k1','XI TKJ 1')");
  s.run("INSERT INTO mapel(id,nama) VALUES('m1','Informatika')");
  s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s1','k1','111','Ani')");
  s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s2','k1','','Budi')");
  s.run("INSERT INTO ajar(id,kelas_id,mapel_id) VALUES('a1','k1','m1')");
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a1','2026-12-01','s1','H')");
};

test('perangkat pertama mengunggah, perangkat kedua mengunduh isi yang sama', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s);
  await A.sy.sekarang();
  assert.equal(A.sy.status().status, 'ok');
  assert.ok(d.file);
  await B.sy.sekarang();
  assert.equal(n(B.s, 'siswa'), 2);
  assert.equal(B.s.get("SELECT status FROM absensi WHERE siswa_id='s1'").status, 'H');
  assert.equal(M.hashPeta(M.bacaPeta(A.s)), M.hashPeta(M.bacaPeta(B.s)));
  assert.equal(B.sy.status().versi, 1, 'penanda perubahan naik supaya tampilan memuat ulang');
});

test('tidak ada perubahan: tidak mengunggah lagi', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A');
  isi(A.s); await A.sy.sekarang();
  const x = d.n; await A.sy.sekarang(); await A.sy.sekarang();
  assert.equal(d.n, x);
});

test('perubahan di dua perangkat pada data berbeda digabung, tidak ada yang hilang', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); await A.sy.sekarang(); await B.sy.sekarang();
  // A (mis. laptop) menilai; B (mis. HP) mengisi absensi, keduanya saat offline
  A.s.run("INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES('p1','u1','a1','2026-12-02','fm')");
  A.s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p1','s1',88)");
  B.s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a1','2026-12-03','s2','S')");
  B.s.run("UPDATE absensi SET status='I' WHERE siswa_id='s1'");
  await A.sy.sekarang(); await B.sy.sekarang(); await A.sy.sekarang();
  for (const x of [A, B]) {
    assert.equal(x.s.get("SELECT nilai FROM nilai WHERE siswa_id='s1'").nilai, 88);
    assert.equal(x.s.get("SELECT status FROM absensi WHERE tgl='2026-12-03'").status, 'S');
    assert.equal(x.s.get("SELECT status FROM absensi WHERE tgl='2026-12-01'").status, 'I');
  }
  assert.equal(M.hashPeta(M.bacaPeta(A.s)), M.hashPeta(M.bacaPeta(B.s)));
});

test('penghapusan di satu perangkat ikut ke perangkat lain', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); await A.sy.sekarang(); await B.sy.sekarang();
  A.s.run("DELETE FROM siswa WHERE id='s2'");
  await A.sy.sekarang(); await B.sy.sekarang();
  assert.equal(n(B.s, 'siswa'), 1);
});

test('bentrok pada baris yang sama: data perangkat yang sedang menggabungkan dipakai, dan jumlah bentrok dilaporkan', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); await A.sy.sekarang(); await B.sy.sekarang();
  A.s.run("UPDATE absensi SET status='S' WHERE siswa_id='s1'");
  B.s.run("UPDATE absensi SET status='A' WHERE siswa_id='s1'");
  await A.sy.sekarang(); await B.sy.sekarang();
  assert.equal(B.sy.status().konflik, 1);
  assert.equal(B.s.get("SELECT status FROM absensi WHERE siswa_id='s1'").status, 'A');
  await A.sy.sekarang();
  assert.equal(A.s.get("SELECT status FROM absensi WHERE siswa_id='s1'").status, 'A', 'kedua perangkat berakhir sama');
});

test('satu menghapus kelas, yang lain menambah data di kelas itu: tidak ada baris yatim', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); await A.sy.sekarang(); await B.sy.sekarang();
  A.s.run("DELETE FROM kelas WHERE id='k1'");
  B.s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s3','k1','','Cici')");
  await A.sy.sekarang(); await B.sy.sekarang(); await A.sy.sekarang();
  for (const x of [A, B]) { assert.equal(n(x.s, 'kelas'), 0); assert.equal(n(x.s, 'siswa'), 0); assert.equal(x.s.all('PRAGMA foreign_key_check').length, 0); }
});

test('kelas dengan nama sama dibuat terpisah di dua perangkat: digabung jadi satu', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  A.s.run("INSERT INTO kelas(id,nama) VALUES('ka','XI TKJ 1')");
  A.s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('sa','ka','','Ani')");
  B.s.run("INSERT INTO kelas(id,nama) VALUES('kb','xi tkj 1')");
  B.s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('sb','kb','','Budi')");
  await A.sy.sekarang(); await B.sy.sekarang(); await A.sy.sekarang();
  for (const x of [A, B]) {
    assert.equal(n(x.s, 'kelas'), 1);
    assert.equal(n(x.s, 'siswa'), 2);
    assert.equal(x.s.get("SELECT COUNT(DISTINCT kelas_id) n FROM siswa").n, 1);
  }
});

test('perangkat baru yang masih kosong tidak menimpa pengaturan di Drive dengan nilai bawaan', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); A.s.run("UPDATE pengaturan SET v='80' WHERE k='kkm'"); A.s.run("INSERT INTO pengaturan(k,v) VALUES('tampil_sekolah','SMKN 5')");
  await A.sy.sekarang(); await B.sy.sekarang();
  assert.equal(B.s.get("SELECT v FROM pengaturan WHERE k='kkm'").v, '80');
  assert.equal(B.s.get("SELECT v FROM pengaturan WHERE k='tampil_sekolah'").v, 'SMKN 5');
});

test('offline: data lokal tetap aman, sinkron otomatis setelah koneksi kembali', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A');
  isi(A.s); d.mati = true;
  await A.sy.sekarang();
  assert.equal(A.sy.status().status, 'offline');
  assert.equal(n(A.s, 'siswa'), 2);
  d.mati = false; await A.sy.sekarang();
  assert.equal(A.sy.status().status, 'ok');
  assert.ok(d.file);
});

test('kata sandi lokal (auth_*) tidak ikut terkirim ke Drive', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A'), B = perangkat(d, 'B');
  isi(A.s); A.s.run("INSERT INTO pengaturan(k,v) VALUES('auth_hash','rahasia')");
  await A.sy.sekarang(); await B.sy.sekarang();
  assert.equal(B.s.get("SELECT COUNT(*) n FROM pengaturan WHERE k LIKE 'auth%'").n, 0);
});

test('data di Drive dari versi aplikasi lebih baru: sinkron berhenti dengan pesan, data lokal utuh', async () => {
  const d = new DriveTiruan(), A = perangkat(d, 'A');
  isi(A.s); await A.sy.sekarang();
  d.file.p = { ...d.file.p, h: 'x', skema: '99' };
  A.s.run("INSERT INTO kelas(id,nama) VALUES('k2','XII')");
  await A.sy.sekarang();
  assert.equal(A.sy.status().status, 'versi');
  assert.equal(n(A.s, 'kelas'), 2);
});
