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
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 10);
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
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 10);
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
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 10);
  assert.equal(s.all('SELECT status FROM absensi').length, 1);
  const p = Object.fromEntries(s.all("SELECT k,v FROM pengaturan WHERE k LIKE 'poin_%'").map((r) => [r.k, r.v]));
  assert.deepEqual(p, { poin_h: '0', poin_s: '0', poin_i: '1', poin_a: '5', poin_b: '5' });
  s.run("INSERT INTO absensi_manual(ajar_id,siswa_id,h,s,i,a,b) VALUES('a','s1',20,1,2,0,1)");
  fails(() => s.run("INSERT INTO absensi_manual(ajar_id,siswa_id,h) VALUES('a','s2',-1)"), /CHECK/i);
  s.close();
});

test('migrasi v8 ke v9: jenis nilai akhir guru mapel (na) bertambah tanpa menghapus nilai yang sudah ada', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-'));
  let { store: s } = openStore(dir);
  base(s);
  s.run("INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES('p1','u1','a','2026-08-01','fm')");
  s.run("INSERT INTO penilaian(id,uid,ajar_id,tgl,jenis) VALUES('p2','u2','a','2026-09-01','sa')");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p1','s1',80)");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p2','s1',90)");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p2','s2',70)");
  // ubah menjadi bentuk database versi 8 (CHECK jenis tanpa 'na')
  s.db.exec('PRAGMA foreign_keys=OFF');
  s.db.exec(`CREATE TABLE penilaian_lama(id TEXT PRIMARY KEY, uid TEXT UNIQUE, ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE, tgl TEXT NOT NULL, jenis TEXT NOT NULL CHECK(jenis IN ('fm','sm','st','sa')), dibuat TEXT NOT NULL DEFAULT (datetime('now')));
INSERT INTO penilaian_lama SELECT id,uid,ajar_id,tgl,jenis,dibuat FROM penilaian;
DROP TABLE penilaian;
ALTER TABLE penilaian_lama RENAME TO penilaian;
CREATE INDEX penilaian_ajar ON penilaian(ajar_id);
PRAGMA user_version=8;`);
  s.db.exec('PRAGMA foreign_keys=ON');
  fails(() => s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p3','a','2026-10-01','na')"), /CHECK/i);
  s.close();
  ({ store: s } = openStore(dir));
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 10);
  assert.deepEqual(s.all('SELECT id,jenis FROM penilaian ORDER BY id').map((r) => [r.id, r.jenis]), [['p1', 'fm'], ['p2', 'sa']]);
  assert.equal(s.get('SELECT COUNT(*) AS n FROM nilai').n, 3);
  assert.equal(s.all('PRAGMA foreign_key_check').length, 0);
  s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p3','a','2026-10-01','na')");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p3','s1',85)");
  fails(() => s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p4','a','2026-10-01','zz')"), /CHECK/i);
  // hapus kelas ajar tetap menghapus penilaian dan nilainya (kunci asing kembali aktif)
  s.run("DELETE FROM ajar WHERE id='a'");
  assert.equal(s.get('SELECT COUNT(*) AS n FROM penilaian').n, 0);
  assert.equal(s.get('SELECT COUNT(*) AS n FROM nilai').n, 0);
  assert.ok(fs.readdirSync(dir).some((f) => /sebelum-v9\.db$/.test(f)), 'salinan sebelum migrasi harus ada');
  s.close();
});

test('migrasi v9 ke v10: kolom KKM per mapel ditambahkan tanpa mengubah data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-db-'));
  let { store: s } = openStore(dir);
  base(s);
  s.run("INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p1','a','2026-08-01','fm')");
  s.run("INSERT INTO nilai(penilaian_id,siswa_id,nilai) VALUES('p1','s1',80)");
  // ubah menjadi bentuk versi 9 (tabel mapel tanpa kolom kkm)
  s.db.exec('PRAGMA foreign_keys=OFF');
  s.db.exec(`CREATE TABLE mapel_lama(id TEXT PRIMARY KEY, nama TEXT NOT NULL COLLATE NOCASE UNIQUE);
INSERT INTO mapel_lama SELECT id,nama FROM mapel;
DROP TABLE mapel;
ALTER TABLE mapel_lama RENAME TO mapel;
PRAGMA user_version=9;`);
  s.db.exec('PRAGMA foreign_keys=ON');
  s.close();
  ({ store: s } = openStore(dir));
  assert.equal(Object.values(s.get('PRAGMA user_version'))[0], 10);
  assert.equal(s.get("SELECT COUNT(*) AS n FROM nilai").n, 1);
  assert.equal(s.get("SELECT kkm FROM mapel WHERE id='m'").kkm, null);
  s.run("UPDATE mapel SET kkm=70 WHERE id='m'");
  assert.equal(s.get("SELECT kkm FROM mapel WHERE id='m'").kkm, 70);
  fails(() => s.run("UPDATE mapel SET kkm=101 WHERE id='m'"), /CHECK/i);
  fails(() => s.run("UPDATE mapel SET kkm=-1 WHERE id='m'"), /CHECK/i);
  assert.ok(fs.readdirSync(dir).some((f) => /sebelum-v10\.db$/.test(f)), 'salinan sebelum migrasi harus ada');
  s.close();
});
