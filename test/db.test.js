'use strict';
/* Menguji aturan di dalam database itu sendiri, terlepas dari server dan tampilan. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../db');

const mk = () => openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-')));
const fails = (fn, re) => assert.throws(fn, (e) => re.test(e.message), 'seharusnya ditolak ' + re);

function base(s) {
  s.run("INSERT INTO kelas(id,nama) VALUES('k','XI A')");
  s.run("INSERT INTO mapel(id,nama) VALUES('m','Mat')");
  s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s1','k','111','Ani')");
  s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s2','k','','Budi')");
  s.run("INSERT INTO ajar(id,kelas_id,mapel_id) VALUES('a','k','m')");
}

test('transaksi: gagal di tengah membatalkan semuanya, tidak ada data setengah jadi', () => {
  const { store: s } = mk();
  assert.throws(() => s.tx(() => {
    s.run("INSERT INTO kelas(id,nama) VALUES('k1','A')");
    s.run("INSERT INTO kelas(id,nama) VALUES('k2','B')");
    s.run("INSERT INTO kelas(id,nama) VALUES('k3','a')"); // bentrok (NOCASE) dengan 'A'
  }));
  assert.equal(s.get('SELECT COUNT(*) n FROM kelas').n, 0);
  // transaksi bersarang ikut batal bersama induknya
  assert.throws(() => s.tx(() => { s.run("INSERT INTO kelas(id,nama) VALUES('x','X')"); s.tx(() => { s.run("INSERT INTO kelas(id,nama) VALUES('y','Y')"); }); throw new Error('gagal'); }));
  assert.equal(s.get('SELECT COUNT(*) n FROM kelas').n, 0);
  // sesudah gagal, transaksi berikutnya tetap normal
  s.tx(() => s.run("INSERT INTO kelas(id,nama) VALUES('ok','OK')"));
  assert.equal(s.get('SELECT COUNT(*) n FROM kelas').n, 1);
  s.close();
});

test('constraint: tidak ada data ganda yang bisa lolos ke database', () => {
  const { store: s } = mk();
  base(s);
  fails(() => s.run("INSERT INTO kelas(id,nama) VALUES('k2','xi a')"), /UNIQUE/i);
  fails(() => s.run("INSERT INTO mapel(id,nama) VALUES('m2','MAT')"), /UNIQUE/i);
  fails(() => s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s3','k','111','Lain')"), /UNIQUE/i);
  s.run("INSERT INTO siswa(id,kelas_id,nisn,nama) VALUES('s3','k','','Tanpa NISN Lagi')"); // NISN kosong boleh berulang
  fails(() => s.run("INSERT INTO ajar(id,kelas_id,mapel_id) VALUES('a2','k','m')"), /UNIQUE/i);
  s.run("INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES('p','u1','a','2026-08-01','fm')");
  fails(() => s.run("INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES('p2','u1','a','2026-08-02','fm')"), /UNIQUE/i);
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p','s1',80)");
  fails(() => s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p','s1',90)"), /UNIQUE/i);
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','H')");
  fails(() => s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','S')"), /UNIQUE/i);
  s.close();
});

test('constraint: nilai, tanggal, jenis, dan status yang tidak valid ditolak database', () => {
  const { store: s } = mk();
  base(s);
  s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p','a','2026-08-01','fm')");
  for (const v of [-1, 100.5, 1000]) fails(() => s.run('INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES(?,?,?)', 'p', 's1', v), /CHECK/i);
  fails(() => s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p','s1',NULL)"), /NOT NULL/i);
  fails(() => s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('q','a','01-08-2026','fm')"), /CHECK/i);
  fails(() => s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('q','a','2026-08-01','zz')"), /CHECK/i);
  fails(() => s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','X')"), /CHECK/i);
  fails(() => s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p','tidak-ada',80)"), /FOREIGN/i);
  s.close();
});

test('hapus berantai: menghapus induk membersihkan semua turunannya', () => {
  const { store: s } = mk();
  base(s);
  s.run("INSERT INTO cp(id,mapel_id,nama) VALUES('c','m','Bil')");
  s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p','a','2026-08-01','fm')");
  s.run("INSERT INTO penilaian_cp(penilaian_id,cp_id) VALUES('p','c')");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p','s1',80)");
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','H')");
  s.run("DELETE FROM kelas WHERE id='k'");
  for (const t of ['siswa', 'ajar', 'penilaian', 'penilaian_cp', 'nilai', 'absensi']) assert.equal(s.get(`SELECT COUNT(*) n FROM ${t}`).n, 0, t);
  assert.equal(s.get('SELECT COUNT(*) n FROM cp').n, 1, 'CP milik mapel, tidak ikut terhapus bersama kelas');
  assert.equal(s.all('PRAGMA foreign_key_check').length, 0);
  s.close();
});

test('database dibuka ulang: skema dan data utuh, versi skema tercatat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-'));
  let { store: s } = openStore(dir);
  base(s); s.close();
  ({ store: s } = openStore(dir));
  assert.equal(s.get('SELECT COUNT(*) n FROM siswa').n, 2);
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 8);
  assert.equal(Object.values(s.get('PRAGMA foreign_keys'))[0], 1);
  s.close();
});

test('migrasi v1 ke v3: data absensi lama utuh dan status Bolos (B) bisa disimpan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-'));
  let { store: s } = openStore(dir);
  base(s);
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','H')");
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s2','A')");
  // ubah menjadi bentuk database versi 1 (CHECK status tanpa 'B')
  s.db.exec(`DROP TABLE absensi;
CREATE TABLE absensi(ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE, tgl TEXT NOT NULL, siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE, status TEXT NOT NULL CHECK(status IN ('H','S','I','A')), PRIMARY KEY(ajar_id, tgl, siswa_id));
INSERT INTO absensi VALUES('a','2026-08-01','s1','H');
INSERT INTO absensi VALUES('a','2026-08-01','s2','A');
PRAGMA user_version=1;`);
  fails(() => s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-02','s1','B')"), /CHECK/i);
  s.close();
  ({ store: s } = openStore(dir));
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 8);
  assert.deepEqual(s.all('SELECT siswa_id,status FROM absensi ORDER BY siswa_id').map((r) => [r.siswa_id, r.status]), [['s1', 'H'], ['s2', 'A']]);
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-02','s1','B')");
  fails(() => s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-02','s2','Z')"), /CHECK/i);
  fails(() => s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-02','s1','H')"), /UNIQUE/i);
  s.close();
});

test('migrasi v2 ke v3: tabel rekap manual dan poin pengurangan default tersedia, data lama utuh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-'));
  let { store: s } = openStore(dir);
  base(s);
  s.run("INSERT INTO absensi(ajar_id,tgl,siswa_id,status) VALUES('a','2026-08-01','s1','B')");
  // ubah menjadi bentuk database versi 2 (belum ada tabel manual dan poin)
  s.db.exec("DROP TABLE absensi_manual; DELETE FROM pengaturan WHERE k LIKE 'poin_%'; PRAGMA user_version=2;");
  s.close();
  ({ store: s } = openStore(dir));
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 8);
  assert.equal(s.all('SELECT status FROM absensi').length, 1);
  const p = Object.fromEntries(s.all("SELECT k,v FROM pengaturan WHERE k LIKE 'poin_%'").map((r) => [r.k, r.v]));
  assert.deepEqual(p, { poin_h: '0', poin_s: '0', poin_i: '1', poin_a: '5', poin_b: '5' });
  s.run("INSERT INTO absensi_manual(ajar_id,siswa_id,h,s,i,a,b) VALUES('a','s1',20,1,2,0,1)");
  fails(() => s.run("INSERT INTO absensi_manual(ajar_id,siswa_id,h) VALUES('a','s2',-1)"), /CHECK/i);
  s.close();
});
