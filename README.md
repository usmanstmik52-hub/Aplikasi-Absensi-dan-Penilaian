# Penilaian Guru Mapel

Aplikasi desktop (Windows, bisa juga macOS/Linux) untuk guru mata pelajaran: absensi harian, penilaian per Capaian Pembelajaran (banyak CP per mapel), rekap nilai, deskripsi e-rapor otomatis, impor siswa dari Excel, dan cadangan ke Excel.

Data disimpan di database SQLite lokal. Tidak ada server luar dan tidak perlu internet.

## Isi proyek

| Berkas | Fungsi |
|---|---|
| `main.js` | Proses utama Electron: menjalankan server lokal lalu membuka jendela aplikasi |
| `server.js` | Server Node.js (HTTP, hanya `127.0.0.1`): API, validasi, transaksi |
| `db.js` | Skema SQLite, aturan anti-data-ganda, cadangan otomatis, pemulihan database rusak |
| `public/index.html` | Tampilan aplikasi |
| `selftest.js` | Uji mandiri di dalam Electron (`npm run selftest`) |
| `test/` | Uji otomatis (`npm test`, `node test/e2e.js`) |
| `.github/workflows/build.yml` | Build otomatis installer Windows di GitHub Actions |

Tidak ada modul native, jadi tidak perlu `electron-rebuild`. Database memakai `node:sqlite` bawaan Node 22+ / Electron 45.

## Menjalankan di komputer sendiri

Butuh Node.js 22.13 atau lebih baru.

```bash
npm install
npm start            # jalankan sebagai aplikasi desktop
npm run server       # atau hanya server, buka http://127.0.0.1:3210 di Chrome
npm test             # uji server dan database
npm run selftest     # uji mandiri di dalam Electron
```

## Membuat installer

```bash
npm run dist:win     # menghasilkan dist/Penilaian Guru Mapel Setup 1.0.0.exe
```

Installer tidak ditandatangani (code signing), jadi Windows SmartScreen bisa menampilkan peringatan "Windows protected your PC". Klik **More info** lalu **Run anyway**.

## GitHub

```bash
git init
git add .
git commit -m "Versi pertama"
git branch -M main
git remote add origin https://github.com/<akun>/penilaian-guru-mapel.git
git push -u origin main
```

Setiap push menjalankan uji otomatis dan membuat installer (unduh dari tab Actions, bagian Artifacts). Untuk rilis resmi:

```bash
git tag v1.0.0
git push origin v1.0.0
```

Installer otomatis dilampirkan ke halaman Releases.

## Login dan keamanan akun

- Saat aplikasi pertama kali dibuka, Anda diminta **membuat akun** (nama pengguna + kata sandi, minimal 8 karakter). Setelah itu, setiap kali aplikasi dibuka wajib **masuk** dulu. Tombol **Keluar** ada di menu samping.
- Saat membuat akun, aplikasi memberi **kode pemulihan** (format `XXXX-XXXX-XXXX-XXXX`) yang hanya tampil sekali. Catat di tempat aman: kode ini satu-satunya cara masuk bila kata sandi lupa (**Lupa kata sandi?** di halaman masuk). Kode baru bisa dibuat di **Data & pengaturan > Keamanan akun**.
- Kata sandi dan kode pemulihan disimpan sebagai hash scrypt berpegaram, bukan teks asli.
- Semua rute data di server (`/api/*`) menolak permintaan tanpa sesi (HTTP 401). Hanya `ping`, `publik`, `login`, `daftar`, `logout`, dan `pulihkan` yang terbuka. Sesi memakai cookie `HttpOnly` + `SameSite=Strict`, berlaku 12 jam sejak aktivitas terakhir, dan hilang saat aplikasi ditutup.
- Lima kali salah sandi berturut-turut mengunci percobaan masuk sementara (30 detik, lalu makin lama hingga 15 menit).
- Mengganti kata sandi atau memulihkan akun mencabut sesi lain.
- **Logo dan nama sekolah**: unggah di **Data & pengaturan > Logo & identitas** (PNG/JPG/WEBP, otomatis dikecilkan). Tampil di halaman masuk dan menu samping.
- Akun, logo, dan nama sekolah disimpan di database yang sama, dan **tidak ikut terhapus** oleh "Hapus semua data". Cadangan Excel tidak berisi kata sandi.
- Catatan: file database di komputer tetap bisa disalin orang yang punya akses ke akun Windows Anda. Login melindungi aplikasi; untuk melindungi berkas itu sendiri, gunakan sandi akun Windows dan enkripsi disk (BitLocker).

## Lokasi data dan cadangan

Lokasi persisnya tertera di menu **Data & pengaturan** > **Cadangan data**. Di Windows biasanya `%APPDATA%\Penilaian Guru Mapel\data`:

- `penilaian.db` — database utama
- `backup\` — salinan otomatis (saat aplikasi dibuka bila salinan terakhir lebih dari 12 jam, lalu tiap jam), serta otomatis sebelum pemulihan atau hapus semua. Disimpan 40 salinan terakhir.
- `error.log` — catatan kesalahan server

Menghapus aplikasi tidak menghapus folder data. Pindah komputer: unduh **cadangan Excel** dari aplikasi lama, lalu di aplikasi baru pakai **Pulihkan dari cadangan**.

Bila `penilaian.db` rusak, aplikasi memulihkan dari salinan terbaru yang sehat dan memberi tahu, sementara berkas rusak disimpan dengan nama `penilaian.rusak-*.db`.

## Bagaimana data ganda dan gagal simpan dicegah

- Semua aturan dipasang di database sebagai constraint: kelas, mapel, kelas ajar, NISN, satu nilai per siswa per penilaian, satu absensi per siswa per tanggal per kelas ajar. Tampilan tidak bisa melewatinya.
- Setiap perubahan dijalankan dalam satu transaksi: berhasil seluruhnya atau dibatalkan seluruhnya.
- Klik ganda pada Simpan penilaian aman: setiap formulir membawa ID unik, server menolak pengiriman kedua.
- Tampilan selalu diganti dengan isi database setelah setiap perubahan. Bila server gagal, pesan merah muncul dan indikator di kanan atas berubah menjadi "Gagal menyimpan".
- Absensi tersimpan otomatis sekitar 0,6 detik setelah klik terakhir, dan dipaksa tersimpan sebelum pindah menu, ganti tanggal, atau tutup jendela.
- Impor siswa aman diulang: siswa yang sudah ada dilewati dan dilaporkan.

## Format Excel impor siswa

File `.xlsx`, baris pertama judul kolom: **NISN**, **Nama**, **Kelas** (urutan bebas, nama kolom boleh mengandung kata itu, misalnya "Nama Siswa"). Format kolom NISN sebagai **Text** agar angka nol di depan tidak hilang. File `.xls` lama: Save As menjadi `.xlsx` dulu.
