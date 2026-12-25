'use strict';
/* Pilihan tahun ajaran/semester tetap tersimpan, dan semua tabel data berpindah ke perangkat lain. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../db');
const M = require('../merge');
const { SyncAkun } = require('../sync');

test('semua tabel database ikut disinkronkan', () => {
  const s = new Store(':memory:');
  const ada = s.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).sort();
  assert.deepEqual(M.TABEL.map((x) => x.t).sort(), ada);
  s.close();
});

test('isi setiap tabel dan periode pilihan sampai di perangkat kedua', async () => {
  let file = null;
  const drive = {
    cari: async () => (file ? { id: 'f', hash: file.h, skema: Number(file.skema) } : null),
    unduh: async () => file.gz,
    unggah: async (_t, _id, gz, p) => { file = { gz, ...p }; },
  };
  const alat = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-p-')); const store = new Store(path.join(dir, 'a.db')); return { store, sync: new SyncAkun({ store, dir, drive, tokenFn: async () => 't' }) }; };
  const a = alat(), b = alat();
  a.store.db.exec(`
    INSERT INTO kelas VALUES('k','XII TKJ'); INSERT INTO mapel VALUES('m','MikroTik',75);
    INSERT INTO cp(id,mapel_id,nama) VALUES('c','m','TP 1'); INSERT INTO siswa VALUES('s','k','1','Ani');
    INSERT INTO ajar VALUES('j','k','m',0);
    INSERT INTO penilaian(id,ajar_id,tgl,jenis) VALUES('p','j','2026-08-01','na');
    INSERT INTO penilaian_cp VALUES('p','c'); INSERT INTO nilai VALUES('p','s',80);
    INSERT INTO absensi VALUES('j','2026-08-01','s','H'); INSERT INTO absensi_manual VALUES('j','s',1,0,0,0,0);
    INSERT INTO wali_kelas VALUES(2026,'k'); INSERT INTO wali_rekap(siswa_id,ta,smt,catatan) VALUES('s',2026,1,'baik');
    INSERT INTO wali_mapel(id,kelas_id,ta,nama) VALUES('w','k',2026,'PAI'); INSERT INTO wali_nilai VALUES('w','s',1,90);
    INSERT INTO riwayat_kelas VALUES('s',2025,'k'); INSERT INTO pengaturan VALUES('tampil_periode','4053');`);
  await a.sync.sekarang();
  await b.sync.sekarang();
  assert.equal(M.hashPeta(M.bacaPeta(b.store)), M.hashPeta(M.bacaPeta(a.store)));
  for (const { t } of M.TABEL) assert.ok(b.store.all(`SELECT * FROM ${t}`).length > 0, t);
  assert.equal(b.store.get("SELECT v FROM pengaturan WHERE k='tampil_periode'").v, '4053');
  a.store.close(); b.store.close();
});
