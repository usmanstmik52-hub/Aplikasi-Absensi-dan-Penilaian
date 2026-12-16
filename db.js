'use strict';
/*
 * Lapisan database SQLite.
 * - Memakai node:sqlite (bawaan Node 22+/Electron baru); bila tidak ada, memakai better-sqlite3 (jika dipasang).
 * - Semua aturan anti-data-ganda dipasang sebagai constraint di database, bukan hanya di tampilan.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function loadEngine() {
  const errs = [];
  try { const { DatabaseSync } = require('node:sqlite'); return { name: 'node:sqlite', open: (f) => new DatabaseSync(f) }; }
  catch (e) { errs.push('node:sqlite: ' + e.message); }
  try { const B = require('better-sqlite3'); return { name: 'better-sqlite3', open: (f) => new B(f) }; }
  catch (e) { errs.push('better-sqlite3: ' + e.message); }
  throw new Error('Mesin database SQLite tidak tersedia. ' + errs.join(' | '));
}

const DATE_CHECK = "GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";
const SCHEMA = `
CREATE TABLE pengaturan(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE kelas(id TEXT PRIMARY KEY, nama TEXT NOT NULL COLLATE NOCASE UNIQUE);
CREATE TABLE mapel(id TEXT PRIMARY KEY, nama TEXT NOT NULL COLLATE NOCASE UNIQUE, kkm INTEGER CHECK(kkm IS NULL OR (kkm >= 0 AND kkm <= 100)));
CREATE TABLE cp(
  id TEXT PRIMARY KEY,
  mapel_id TEXT NOT NULL REFERENCES mapel(id) ON DELETE CASCADE,
  kode TEXT NOT NULL DEFAULT '', nama TEXT NOT NULL,
  isi TEXT NOT NULL DEFAULT '', ok TEXT NOT NULL DEFAULT '', kurang TEXT NOT NULL DEFAULT '',
  smt INTEGER NOT NULL DEFAULT 1 CHECK(smt IN (0,1,2)),
  ta INTEGER NOT NULL DEFAULT 0,
  tingkat INTEGER NOT NULL DEFAULT 0 CHECK(tingkat BETWEEN 0 AND 13));
CREATE TABLE siswa(
  id TEXT PRIMARY KEY,
  kelas_id TEXT NOT NULL REFERENCES kelas(id) ON DELETE CASCADE,
  nisn TEXT NOT NULL DEFAULT '', nama TEXT NOT NULL);
CREATE UNIQUE INDEX siswa_nisn_unik ON siswa(nisn) WHERE nisn <> '';
CREATE INDEX siswa_kelas ON siswa(kelas_id);
CREATE TABLE ajar(
  id TEXT PRIMARY KEY,
  kelas_id TEXT NOT NULL REFERENCES kelas(id) ON DELETE CASCADE,
  mapel_id TEXT NOT NULL REFERENCES mapel(id) ON DELETE CASCADE,
  done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),
  UNIQUE(kelas_id, mapel_id));
CREATE TABLE penilaian(
  id TEXT PRIMARY KEY,
  uid TEXT UNIQUE,
  ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE,
  tgl TEXT NOT NULL CHECK(tgl ${DATE_CHECK}),
  jenis TEXT NOT NULL CHECK(jenis IN ('fm','sm','st','sa','na')),
  dibuat TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX penilaian_ajar ON penilaian(ajar_id);
CREATE TABLE penilaian_cp(
  penilaian_id TEXT NOT NULL REFERENCES penilaian(id) ON DELETE CASCADE,
  cp_id TEXT NOT NULL REFERENCES cp(id) ON DELETE CASCADE,
  PRIMARY KEY(penilaian_id, cp_id));
CREATE TABLE nilai(
  penilaian_id TEXT NOT NULL REFERENCES penilaian(id) ON DELETE CASCADE,
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  nilai REAL NOT NULL CHECK(nilai >= 0 AND nilai <= 100),
  PRIMARY KEY(penilaian_id, siswa_id));
CREATE TABLE absensi(
  ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE,
  tgl TEXT NOT NULL CHECK(tgl ${DATE_CHECK}),
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('H','S','I','A','B')),
  PRIMARY KEY(ajar_id, tgl, siswa_id));
`;

const WALI_SQL = `CREATE TABLE IF NOT EXISTS wali_kelas(
  ta INTEGER PRIMARY KEY,
  kelas_id TEXT NOT NULL REFERENCES kelas(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS wali_rekap(
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  ta INTEGER NOT NULL,
  smt INTEGER NOT NULL CHECK(smt IN (1,2)),
  s INTEGER NOT NULL DEFAULT 0 CHECK(s BETWEEN 0 AND 999),
  i INTEGER NOT NULL DEFAULT 0 CHECK(i BETWEEN 0 AND 999),
  a INTEGER NOT NULL DEFAULT 0 CHECK(a BETWEEN 0 AND 999),
  catatan TEXT NOT NULL DEFAULT '',
  langgar INTEGER NOT NULL DEFAULT 0 CHECK(langgar BETWEEN 0 AND 999),
  bolos INTEGER NOT NULL DEFAULT 0 CHECK(bolos BETWEEN 0 AND 999),
  PRIMARY KEY(siswa_id, ta, smt));
CREATE TABLE IF NOT EXISTS riwayat_kelas(
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  ta INTEGER NOT NULL,
  kelas_id TEXT NOT NULL REFERENCES kelas(id) ON DELETE CASCADE,
  PRIMARY KEY(siswa_id, ta));
`;
const WALI2_SQL = `CREATE TABLE IF NOT EXISTS wali_mapel(
  id TEXT PRIMARY KEY,
  kelas_id TEXT NOT NULL REFERENCES kelas(id) ON DELETE CASCADE,
  ta INTEGER NOT NULL,
  nama TEXT NOT NULL COLLATE NOCASE,
  kkm INTEGER CHECK(kkm IS NULL OR (kkm BETWEEN 0 AND 100)),
  ajar_id TEXT REFERENCES ajar(id) ON DELETE SET NULL,
  pakai INTEGER NOT NULL DEFAULT 1 CHECK(pakai IN (0,1)),
  UNIQUE(kelas_id, ta, nama));
CREATE TABLE IF NOT EXISTS wali_nilai(
  wmapel_id TEXT NOT NULL REFERENCES wali_mapel(id) ON DELETE CASCADE,
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  smt INTEGER NOT NULL CHECK(smt IN (1,2)),
  nilai REAL NOT NULL CHECK(nilai BETWEEN 0 AND 100),
  PRIMARY KEY(wmapel_id, siswa_id, smt));
`;
const MANUAL_SQL = `CREATE TABLE IF NOT EXISTS absensi_manual(
  ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE,
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  h INTEGER NOT NULL DEFAULT 0 CHECK(h BETWEEN 0 AND 999),
  s INTEGER NOT NULL DEFAULT 0 CHECK(s BETWEEN 0 AND 999),
  i INTEGER NOT NULL DEFAULT 0 CHECK(i BETWEEN 0 AND 999),
  a INTEGER NOT NULL DEFAULT 0 CHECK(a BETWEEN 0 AND 999),
  b INTEGER NOT NULL DEFAULT 0 CHECK(b BETWEEN 0 AND 999),
  PRIMARY KEY(ajar_id, siswa_id));
`;
const POIN_DEFAULT = { poin_h: 0, poin_s: 0, poin_i: 1, poin_a: 5, poin_b: 5 };

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function defaultTahun(d = new Date()) {
  const y = d.getFullYear(), m = d.getMonth() + 1;
  return m >= 7 ? { tahun: `${y}/${y + 1}`, semester: 'Ganjil' } : { tahun: `${y - 1}/${y}`, semester: 'Genap' };
}

// Memberi tahun ajaran pada TP yang belum punya (ta=0). TP yang dipakai di beberapa tahun disalin per tahun.
function isiTahunCp(s) {
  const TA = (k) => `(CAST(substr(${k},1,4) AS INTEGER) - (CAST(substr(${k},6,2) AS INTEGER) < 7))`;
  const akhir = s.get('SELECT MAX(tgl) AS t FROM (SELECT tgl FROM penilaian UNION ALL SELECT tgl FROM absensi)').t;
  const bawaan = akhir ? Number(akhir.slice(0, 4)) - (Number(akhir.slice(5, 7)) < 7 ? 1 : 0) : Number(defaultTahun().tahun.slice(0, 4));
  for (const c of s.all('SELECT id FROM cp WHERE ta=0')) {
    const tahun = s.all(`SELECT DISTINCT ${TA('p.tgl')} AS y FROM penilaian_cp pc JOIN penilaian p ON p.id=pc.penilaian_id WHERE pc.cp_id=? ORDER BY y`, c.id).map((r) => r.y);
    s.run('UPDATE cp SET ta=? WHERE id=?', tahun[0] ?? bawaan, c.id);
    for (const y of tahun.slice(1)) {
      const id = crypto.randomBytes(6).toString('hex');
      s.run('INSERT INTO cp(id,mapel_id,kode,nama,isi,ok,kurang,smt,ta,tingkat) SELECT ?,mapel_id,kode,nama,isi,ok,kurang,smt,?,tingkat FROM cp WHERE id=?', id, y, c.id);
      s.run(`UPDATE penilaian_cp SET cp_id=? WHERE cp_id=? AND penilaian_id IN (SELECT id FROM penilaian WHERE ${TA('tgl')}=?)`, id, c.id, y);
    }
  }
}

class Store {
  constructor(file) {
    const eng = loadEngine();
    this.engine = eng.name;
    this.file = file;
    this.db = eng.open(file);
    this.cache = new Map();
    this.depth = 0;
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=FULL');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.migrate();
    // Kode lama "CP-n" / nama bawaan "CP n" diganti menjadi TP.
    this.run("UPDATE cp SET kode='TP-'||substr(kode,4) WHERE kode GLOB 'CP-[0-9]*'");
    this.run("UPDATE cp SET nama='TP '||substr(nama,4) WHERE nama GLOB 'CP [0-9]*'");
  }
  migrate() {
    let v = Number(Object.values(this.get('PRAGMA user_version'))[0]);
    if (v > 12) throw new Error('Database dibuat oleh versi aplikasi yang lebih baru. Perbarui aplikasi.');
    const ins = (k, val) => this.run('INSERT OR IGNORE INTO pengaturan(k,v) VALUES(?,?)', k, String(val));
    if (v === 0) {
      this.tx(() => {
        this.db.exec(SCHEMA);
        this.db.exec(MANUAL_SQL);
        this.db.exec(WALI_SQL);
        this.db.exec(WALI2_SQL);
        const d = defaultTahun();
        ins('tahun', d.tahun); ins('semester', d.semester); ins('kkm', 75);
        ins('bobot_fm', 20); ins('bobot_sm', 30); ins('bobot_st', 20); ins('bobot_sa', 30);
        Object.entries(POIN_DEFAULT).forEach(([k, val]) => ins(k, val));
        this.db.exec('PRAGMA user_version=12');
      });
      return;
    }
    if (v < 8) {
      // Salinan database sebelum diubah ke versi 8.
      /* eslint-disable-next-line */
      const salinan = this.file.replace(/\.db$/, '') + '.sebelum-v8.db';
      if (!fs.existsSync(salinan)) this.snapshotTo(salinan);
    }
    if (v < 9) {
      // Salinan database sebelum jenis penilaian "nilai akhir guru mapel" ditambahkan (versi 9).
      const salinan9 = this.file.replace(/\.db$/, '') + '.sebelum-v9.db';
      if (!fs.existsSync(salinan9)) this.snapshotTo(salinan9);
    }
    if (v < 10) {
      // Salinan database sebelum KKM per mata pelajaran ditambahkan (versi 10).
      const salinan10 = this.file.replace(/\.db$/, '') + '.sebelum-v10.db';
      if (!fs.existsSync(salinan10)) this.snapshotTo(salinan10);
    }
    if (v < 12) {
      // Salinan database sebelum TP per tingkat kelas (v11) dan nilai mapel wali kelas (v12) ditambahkan.
      const salinan12 = this.file.replace(/\.db$/, '') + (v < 11 ? '.sebelum-v11.db' : '.sebelum-v12.db');
      if (!fs.existsSync(salinan12)) this.snapshotTo(salinan12);
    }
    if (v === 1) {
      // v2: status absensi bertambah 'B' (bolos). SQLite tidak bisa mengubah CHECK, jadi tabel dibangun ulang.
      this.tx(() => {
        this.db.exec(`CREATE TABLE absensi_baru(
  ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE,
  tgl TEXT NOT NULL CHECK(tgl ${DATE_CHECK}),
  siswa_id TEXT NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('H','S','I','A','B')),
  PRIMARY KEY(ajar_id, tgl, siswa_id));
INSERT INTO absensi_baru(ajar_id,tgl,siswa_id,status) SELECT ajar_id,tgl,siswa_id,status FROM absensi;
DROP TABLE absensi;
ALTER TABLE absensi_baru RENAME TO absensi;`);
        this.db.exec('PRAGMA user_version=2');
      });
      v = 2;
    }
    if (v === 2) {
      // v3: rekap kehadiran manual per siswa + pengaturan poin pengurangan nilai per status absensi.
      this.tx(() => {
        this.db.exec(MANUAL_SQL);
        Object.entries(POIN_DEFAULT).forEach(([k, val]) => ins(k, val));
        this.db.exec('PRAGMA user_version=3');
      });
      v = 3;
    }
    if (v === 3) {
      // v4: TP per semester. smt: 1 = Ganjil, 2 = Genap, 0 = keduanya (ditentukan dari tanggal penilaian yang memakainya).
      this.tx(() => {
        this.tambahKolomCp('smt', 'INTEGER NOT NULL DEFAULT 1 CHECK(smt IN (0,1,2))');
        const pakai = (op) => `SELECT pc.cp_id FROM penilaian_cp pc JOIN penilaian p ON p.id=pc.penilaian_id WHERE CAST(substr(p.tgl,6,2) AS INTEGER) ${op}`;
        this.db.exec(`UPDATE cp SET smt=2 WHERE id IN (${pakai('<7')})`);
        this.db.exec(`UPDATE cp SET smt=0 WHERE smt=2 AND id IN (${pakai('>=7')})`);
        this.db.exec('PRAGMA user_version=4');
      });
      v = 4;
    }
    if (v === 4) {
      // v5: TP per tahun ajaran (ta = tahun awal, mis. 2026 untuk 2026/2027).
      this.tx(() => {
        this.tambahKolomCp('ta', 'INTEGER NOT NULL DEFAULT 0');
        isiTahunCp(this);
        this.db.exec('PRAGMA user_version=5');
      });
      v = 5;
    }
    if (v === 5) {
      // v6: mode wali kelas (wali kelas per tahun ajaran, ketidakhadiran dan catatan per semester, riwayat kenaikan kelas).
      this.tx(() => {
        this.db.exec(WALI_SQL);
        this.db.exec('PRAGMA user_version=6');
      });
      v = 6;
    }
    if (v === 6) {
      // v7: jumlah pelanggaran tata tertib per siswa per semester (untuk catatan wali kelas).
      this.tx(() => {
        if (!this.all('PRAGMA table_info(wali_rekap)').some((c) => c.name === 'langgar')) this.db.exec('ALTER TABLE wali_rekap ADD COLUMN langgar INTEGER NOT NULL DEFAULT 0 CHECK(langgar BETWEEN 0 AND 999)');
        this.db.exec('PRAGMA user_version=7');
      });
      v = 7;
    }
    if (v === 7) {
      // v8: jumlah bolos (pelanggaran berat) dipisah dari alpa.
      this.tx(() => {
        if (!this.all('PRAGMA table_info(wali_rekap)').some((c) => c.name === 'bolos')) this.db.exec('ALTER TABLE wali_rekap ADD COLUMN bolos INTEGER NOT NULL DEFAULT 0 CHECK(bolos BETWEEN 0 AND 999)');
        this.db.exec('PRAGMA user_version=8');
      });
      v = 8;
    }
    if (v === 8) {
      // v9: jenis penilaian bertambah 'na' (nilai akhir dari guru mapel). SQLite tidak bisa mengubah CHECK, jadi tabel penilaian dibangun ulang.
      // Kunci asing dimatikan selama proses supaya nilai dan TP yang terkait tidak ikut terhapus, lalu diperiksa lagi.
      this.db.exec('PRAGMA foreign_keys=OFF');
      try {
        this.tx(() => {
          this.db.exec(`CREATE TABLE penilaian_baru(
  id TEXT PRIMARY KEY,
  uid TEXT UNIQUE,
  ajar_id TEXT NOT NULL REFERENCES ajar(id) ON DELETE CASCADE,
  tgl TEXT NOT NULL CHECK(tgl ${DATE_CHECK}),
  jenis TEXT NOT NULL CHECK(jenis IN ('fm','sm','st','sa','na')),
  dibuat TEXT NOT NULL DEFAULT (datetime('now')));
INSERT INTO penilaian_baru(id,uid,ajar_id,tgl,jenis,dibuat) SELECT id,uid,ajar_id,tgl,jenis,dibuat FROM penilaian;
DROP TABLE penilaian;
ALTER TABLE penilaian_baru RENAME TO penilaian;
CREATE INDEX penilaian_ajar ON penilaian(ajar_id);`);
          if (this.all('PRAGMA foreign_key_check').length) throw new Error('Migrasi database ke versi 9 dibatalkan: data tidak konsisten.');
          this.db.exec('PRAGMA user_version=9');
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys=ON');
      }
      v = 9;
    }
    if (v === 9) {
      // v10: KKM per mata pelajaran (kosong = memakai KKM umum di Data & pengaturan).
      this.tx(() => {
        if (!this.all('PRAGMA table_info(mapel)').some((c) => c.name === 'kkm')) this.db.exec('ALTER TABLE mapel ADD COLUMN kkm INTEGER CHECK(kkm IS NULL OR (kkm >= 0 AND kkm <= 100))');
        this.db.exec('PRAGMA user_version=10');
      });
      v = 10;
    }
    if (v === 10) {
      // v11: TP per tingkat kelas (tingkat: 0 = semua kelas, 10 = kelas 10, dst.) agar TP kelas 10, 11, dan 12 tidak tercampur.
      this.tx(() => {
        this.tambahKolomCp('tingkat', 'INTEGER NOT NULL DEFAULT 0 CHECK(tingkat BETWEEN 0 AND 13)');
        this.db.exec('PRAGMA user_version=11');
      });
      v = 11;
    }
    if (v === 11) {
      // v12: nilai mata pelajaran untuk wali kelas (daftar mapel kelas, nilai manual, pilihan mapel yang dirata-ratakan).
      this.tx(() => {
        this.db.exec(WALI2_SQL);
        this.db.exec('PRAGMA user_version=12');
      });
    }
  }
  tambahKolomCp(nama, tipe) {
    if (!this.all('PRAGMA table_info(cp)').some((c) => c.name === nama)) this.db.exec(`ALTER TABLE cp ADD COLUMN ${nama} ${tipe}`);
  }
  stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }
  run(sql, ...p) { return this.stmt(sql).run(...p); }
  get(sql, ...p) { return this.stmt(sql).get(...p); }
  all(sql, ...p) { return this.stmt(sql).all(...p); }
  tx(fn) {
    if (this.depth) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* sudah rollback */ } throw e; }
    finally { this.depth = 0; }
  }
  snapshotTo(file) {
    if (fs.existsSync(file)) throw new Error('Berkas cadangan sudah ada: ' + file);
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }
  close() {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* abaikan */ }
    this.cache.clear();
    try { this.db.close(); } catch { /* sudah tertutup */ }
  }
}

function listBackups(backupDir) {
  try {
    return fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).map((f) => {
      const st = fs.statSync(path.join(backupDir, f));
      return { nama: f, ukuran: st.size, waktu: st.mtime.toISOString(), mtimeMs: st.mtimeMs };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { return []; }
}

function pruneBackups(backupDir, keep = 40) {
  const all = listBackups(backupDir);
  all.slice(keep).forEach((b) => { try { fs.unlinkSync(path.join(backupDir, b.nama)); } catch { /* abaikan */ } });
}

function backupNow(store, backupDir, reason = 'manual') {
  fs.mkdirSync(backupDir, { recursive: true });
  let name = `penilaian-${stamp()}-${reason}.db`, n = 1;
  while (fs.existsSync(path.join(backupDir, name))) name = `penilaian-${stamp()}-${reason}-${n++}.db`;
  const file = path.join(backupDir, name);
  store.snapshotTo(file);
  pruneBackups(backupDir);
  return file;
}

function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'penilaian.db');
  const backupDir = path.join(dataDir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const tryOpen = () => {
    const s = new Store(file);
    try {
      const r = s.get('PRAGMA quick_check');
      if (!r || Object.values(r)[0] !== 'ok') throw new Error('Pemeriksaan integritas database gagal');
      return s;
    } catch (e) { s.close(); throw e; }
  };
  let store, warning = null;
  try {
    store = tryOpen();
  } catch (e) {
    if (!fs.existsSync(file)) throw e;
    const rusak = file.replace(/\.db$/, `.rusak-${stamp()}.db`);
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(file + ext)) fs.renameSync(file + ext, rusak + ext);
    }
    for (const b of listBackups(backupDir)) {
      try {
        fs.copyFileSync(path.join(backupDir, b.nama), file);
        store = tryOpen();
        warning = `Database utama rusak (${e.message}). Data dipulihkan dari cadangan ${b.nama}. Berkas rusak disimpan sebagai ${path.basename(rusak)}.`;
        break;
      } catch { for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(file + ext); } catch { /* abaikan */ } } }
    }
    if (!store) {
      store = tryOpen();
      warning = `Database utama rusak (${e.message}) dan tidak ada cadangan yang bisa dipakai. Database kosong dibuat; berkas rusak disimpan sebagai ${path.basename(rusak)}.`;
    }
  }
  return { store, file, backupDir, warning };
}

module.exports = { Store, isiTahunCp, openStore, backupNow, listBackups, pruneBackups, stamp, defaultTahun };
