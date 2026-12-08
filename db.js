'use strict';
/*
 * Lapisan database SQLite.
 * - Memakai node:sqlite (bawaan Node 22+/Electron baru); bila tidak ada, memakai better-sqlite3 (jika dipasang).
 * - Semua aturan anti-data-ganda dipasang sebagai constraint di database, bukan hanya di tampilan.
 */
const fs = require('node:fs');
const path = require('node:path');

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
CREATE TABLE mapel(id TEXT PRIMARY KEY, nama TEXT NOT NULL COLLATE NOCASE UNIQUE);
CREATE TABLE cp(
  id TEXT PRIMARY KEY,
  mapel_id TEXT NOT NULL REFERENCES mapel(id) ON DELETE CASCADE,
  kode TEXT NOT NULL DEFAULT '', nama TEXT NOT NULL,
  isi TEXT NOT NULL DEFAULT '', ok TEXT NOT NULL DEFAULT '', kurang TEXT NOT NULL DEFAULT '');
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
  jenis TEXT NOT NULL CHECK(jenis IN ('fm','sm','st','sa')),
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
  }
  migrate() {
    let v = Number(Object.values(this.get('PRAGMA user_version'))[0]);
    if (v > 3) throw new Error('Database dibuat oleh versi aplikasi yang lebih baru. Perbarui aplikasi.');
    const ins = (k, val) => this.run('INSERT OR IGNORE INTO pengaturan(k,v) VALUES(?,?)', k, String(val));
    if (v === 0) {
      this.tx(() => {
        this.db.exec(SCHEMA);
        this.db.exec(MANUAL_SQL);
        const d = defaultTahun();
        ins('tahun', d.tahun); ins('semester', d.semester); ins('kkm', 75);
        ins('bobot_fm', 20); ins('bobot_sm', 30); ins('bobot_st', 20); ins('bobot_sa', 30);
        Object.entries(POIN_DEFAULT).forEach(([k, val]) => ins(k, val));
        this.db.exec('PRAGMA user_version=3');
      });
      return;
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
    }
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

module.exports = { openStore, backupNow, listBackups, pruneBackups, stamp, defaultTahun };
