'use strict';
/*
 * Sinkronisasi satu akun: database lokal <-> satu file di Google Drive.
 * - "Dasar" = salinan terakhir yang sudah sama dengan Drive (base.db.gz + sync.json).
 * - Siklus: bandingkan isi lokal, isi Drive, dan dasar. Hanya lokal berubah -> unggah. Hanya Drive berubah -> gabungkan ke lokal.
 *   Keduanya berubah -> gabung 3 arah (lihat merge.js), lalu unggah hasilnya.
 * - Jaringan putus tidak mengganggu pemakaian; siklus diulang otomatis.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Store } = require('./db');
const { GoogleError } = require('./google');
const M = require('./merge');

const SKEMA = 12; // sama dengan PRAGMA user_version terbaru di db.js

class SyncAkun {
  constructor({ store, dir, tokenFn, drive, versi = '', perangkat = os.hostname() }) {
    this.store = store; this.dir = dir; this.tokenFn = tokenFn; this.drive = drive; this.versiApp = versi; this.perangkat = String(perangkat).slice(0, 40);
    this.fSync = path.join(dir, 'sync.json');
    this.fDasar = path.join(dir, 'base.db.gz');
    this.st = this.#muat();
    this.info = { status: 'diam', terakhir: this.st.terakhir || null, pesan: '', versi: 0, konflik: 0 };
    this.kotor = false; this.jalan = null; this.ulang = false; this.berhenti = false;
    this.tDebounce = null; this.tBerkala = null;
  }
  #muat() { try { const j = JSON.parse(fs.readFileSync(this.fSync, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
  #catatDasar(gz, hash) {
    const tmp = this.fDasar + '.tmp';
    fs.writeFileSync(tmp, gz); fs.renameSync(tmp, this.fDasar);
    this.st = { baseHash: hash, terakhir: new Date().toISOString() };
    fs.writeFileSync(this.fSync, JSON.stringify(this.st));
  }

  jadwalkan(ms = 4000) {
    if (this.berhenti) return;
    this.kotor = true;
    clearTimeout(this.tDebounce);
    this.tDebounce = setTimeout(() => { this.sekarang().catch(() => {}); }, ms);
    this.tDebounce.unref();
  }
  mulaiBerkala(ms = 180000) {
    if (this.tBerkala) return;
    this.tBerkala = setInterval(() => { this.sekarang().catch(() => {}); }, ms);
    this.tBerkala.unref();
  }
  status() { return { ...this.info, menunggu: this.kotor, berjalan: !!this.jalan }; }

  // Menjalankan satu siklus; bila sedang berjalan, siklus berikutnya dijalankan setelahnya.
  sekarang() {
    if (this.berhenti) return Promise.resolve(this.status());
    if (this.jalan) { this.ulang = true; return this.jalan; }
    this.jalan = (async () => {
      try {
        do {
          this.ulang = false;
          await this.#siklus();
        } while (this.ulang && !this.berhenti);
      } finally { this.jalan = null; }
      return this.status();
    })();
    return this.jalan;
  }

  async #siklus() {
    this.info.status = 'sinkron'; this.info.pesan = '';
    try {
      await this.#satuKali();
      this.info.status = 'ok'; this.info.terakhir = this.st.terakhir;
    } catch (e) {
      const j = e instanceof GoogleError ? e.jenis : e && e.jenis ? e.jenis : 'galat';
      this.info.status = { offline: 'offline', masuk: 'masuk', versi: 'versi', penuh: 'penuh', sibuk: 'offline', izin: 'masuk' }[j] || 'galat';
      this.info.pesan = e && e.message || 'Sinkronisasi gagal';
      this.kotor = true; // belum terkirim: dicoba lagi, termasuk saat aplikasi ditutup
      if (this.info.status === 'galat') this.log && this.log(e);
    }
  }

  async #satuKali() {
    const token = await this.tokenFn();
    const meta0 = await this.drive.cari(token);
    const L0 = M.bacaPeta(this.store), hL0 = M.hashPeta(L0), dasar = this.st.baseHash || null;
    if (meta0 && meta0.skema > SKEMA) throw Object.assign(new Error('Data di Google Drive dibuat versi aplikasi yang lebih baru. Perbarui aplikasi.'), { jenis: 'versi' });
    if (meta0 && meta0.hash === hL0) { const p = this.#potret(); this.#catatDasar(p.gz, p.hash); this.kotor = false; return; }
    const jauhBerubah = !!meta0 && meta0.hash !== dasar, lokalBerubah = hL0 !== dasar;
    if (meta0 && !jauhBerubah && !lokalBerubah) { this.kotor = false; return; }

    let R = null, hR = null;
    if (jauhBerubah) {
      R = this.#petaDariGz(await this.drive.unduh(token, meta0.id));
      hR = M.hashPeta(R);
    }

    // ---- tanpa await dari sini sampai potret: data lokal tidak bisa berubah di tengah penggabungan ----
    this.kotor = false;
    let perubahan = 0;
    if (R) {
      const L = M.bacaPeta(this.store), B = this.#petaDasar();
      const g = M.gabung(B, L, R, { jauhMenang: !this.st.baseHash });
      M.rapikan(g.M);
      perubahan = M.terapkan(this.store, g.M, L);
      this.info.konflik = g.konflik;
      if (perubahan) this.info.versi++;
    }
    const p = this.#potret();
    const perluUnggah = !R || p.hash !== hR;
    // ---- selesai bagian sinkron ----

    if (perluUnggah) {
      const meta1 = await this.drive.cari(token);
      if ((meta1 ? meta1.hash : null) !== (meta0 ? meta0.hash : null)) { this.ulang = true; this.kotor = true; return; } // perangkat lain baru saja mengunggah
      await this.drive.unggah(token, meta1 && meta1.id, p.gz, { h: p.hash, skema: String(SKEMA), perangkat: this.perangkat, app: String(this.versiApp).slice(0, 20) });
    }
    this.#catatDasar(p.gz, p.hash);
  }

  #potret() {
    const d = fs.mkdtempSync(path.join(this.dir, 'tmp-')), f = path.join(d, 's.db');
    try {
      this.store.snapshotTo(f);
      return { gz: zlib.gzipSync(fs.readFileSync(f)), hash: M.hashPeta(M.bacaPeta(this.store)) };
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
  #petaDariGz(gz) {
    const d = fs.mkdtempSync(path.join(this.dir, 'tmp-')), f = path.join(d, 'j.db');
    let s = null;
    try {
      fs.writeFileSync(f, zlib.gunzipSync(gz));
      try { s = new Store(f); } catch (e) { throw Object.assign(new Error('Data di Google Drive tidak bisa dibuka: ' + e.message), { jenis: /lebih baru/.test(e.message) ? 'versi' : 'galat' }); }
      return M.bacaPeta(s);
    } finally { if (s) s.close(); fs.rmSync(d, { recursive: true, force: true }); }
  }
  #petaDasar() {
    try {
      const P = this.#petaDariGz(fs.readFileSync(this.fDasar));
      if (M.hashPeta(P) === this.st.baseHash) return P;
    } catch { /* tidak ada dasar: dianggap kosong, hasilnya gabungan dua sisi */ }
    return M.petaKosong();
  }

  // Dipanggil saat aplikasi ditutup atau keluar: kirim perubahan terakhir (dibatasi waktunya).
  async tutup(batasMs = 6000) {
    clearTimeout(this.tDebounce); clearInterval(this.tBerkala); this.tBerkala = null;
    try {
      if (this.kotor || !this.st.baseHash) {
        let t;
        await Promise.race([this.sekarang(), new Promise((r) => { t = setTimeout(r, batasMs); })]);
        clearTimeout(t);
      } else if (this.jalan) await Promise.race([this.jalan, new Promise((r) => setTimeout(r, batasMs).unref())]);
    } catch { /* data tetap aman di lokal */ }
    this.berhenti = true;
  }
}

module.exports = { SyncAkun, SKEMA };
