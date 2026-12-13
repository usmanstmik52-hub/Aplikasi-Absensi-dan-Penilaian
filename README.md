# Pilar Guru

Aplikasi desktop (Windows, bisa juga macOS/Linux) untuk guru mata pelajaran: absensi harian, penilaian per Capaian Pembelajaran (banyak CP per mapel), rekap nilai, deskripsi e-rapor otomatis, impor siswa dari Excel, dan cadangan ke Excel.

Data disimpan di database SQLite lokal, dan bisa dipakai tanpa internet. Secara opsional, guru dapat **masuk dengan akun Google** agar datanya otomatis tersinkron ke Google Drive miliknya sendiri dan bisa dibuka di perangkat lain (lihat bagian *Masuk dengan Google dan sinkronisasi*).

## Isi proyek

| Berkas | Fungsi |
|---|---|
| `main.js` | Proses utama Electron: menjalankan server lokal lalu membuka jendela aplikasi |
| `server.js` | Server Node.js (HTTP, hanya `127.0.0.1`): API, validasi, transaksi |
| `db.js` | Skema SQLite, aturan anti-data-ganda, cadangan otomatis, pemulihan database rusak |
| `google.js` | Masuk dengan Google (OAuth, PKCE) dan klien Google Drive, tanpa pustaka tambahan |
| `sync.js` | Siklus sinkronisasi database lokal dengan Google Drive |
| `merge.js` | Penggabungan data dari dua perangkat (per baris, 3 arah) |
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
npm run dist:win     # menghasilkan dist/Pilar-Guru-Setup-<versi>.exe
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

## Masuk dengan Google dan sinkronisasi

Setiap guru masuk dengan email Google masing-masing dan mendapat database sendiri. Data disimpan di komputer, lalu otomatis disalin ke **folder tersembunyi aplikasi di Google Drive guru itu sendiri** (scope `drive.appdata`: aplikasi tidak bisa melihat file Drive lain, dan guru lain tidak bisa melihat data ini). Masuk dengan akun yang sama di komputer lain, dan data yang sama muncul sendiri. Akun lokal lama (nama pengguna + kata sandi) tetap bisa dipakai tanpa Google.

### Langkah satu kali untuk pembuat aplikasi (gratis)

1. Buka <https://console.cloud.google.com>, buat **project** baru.
2. **APIs & Services > Library**: aktifkan **Google Drive API**.
3. **OAuth consent screen** (Google Auth Platform): pilih **External**, isi nama aplikasi dan email dukungan. Di **Scopes** tambahkan `.../auth/drive.appdata` (bersama `openid`, `email`, `profile`).
4. Selama status **Testing**, hanya email yang didaftarkan di **Test users** yang bisa masuk, dan Google membatalkan izin tiap 7 hari (guru harus masuk ulang seminggu sekali). Agar tidak begitu, ubah **Publishing status** menjadi **In production**. Scope yang dipakai tidak tergolong sensitif, jadi umumnya tidak perlu verifikasi keamanan penuh.
5. **Credentials > Create credentials > OAuth client ID**, jenis **Desktop app**. Unduh JSON-nya.
6. Ganti nama berkas itu menjadi `google-config.json` dan letakkan di folder proyek (sejajar `package.json`). Contoh isinya ada di `google-config.example.json`. Berkas ini ikut masuk ke installer. Untuk aplikasi desktop, Google menganggap *client secret* bukan rahasia sungguhan, tetapi sebaiknya repositori GitHub-nya dibuat private.

Tanpa berkas ini, aplikasi tetap jalan seperti biasa dan tombol Google tidak muncul. Untuk uji coba, bisa juga memakai variabel lingkungan `GOOGLE_CLIENT_ID` dan `GOOGLE_CLIENT_SECRET`.

### Cara kerja

- **Masuk**: tombol *Masuk dengan Google* membuka browser, pilih akun, izinkan, lalu aplikasi lanjut sendiri. Bila *Ingat akun ini* dicentang, lain kali cukup klik *Lanjutkan sebagai ...* (tanpa internet). Token disimpan terenkripsi memakai penyimpanan aman sistem (Windows DPAPI).
- **Komputer bersama**: pakai *Keluar & lupakan akun ini* di Data & pengaturan. Izin dicabut dan akun tidak lagi tampil di layar masuk.
- **Sinkron otomatis**: beberapa detik setelah ada perubahan, tiap 3 menit, saat jendela aplikasi aktif kembali, dan saat aplikasi ditutup. Indikator **Drive:** di kanan atas menunjukkan statusnya. Klik indikator itu untuk sinkron sekarang.
- **Offline**: aplikasi tetap bisa dipakai penuh. Perubahan terkirim sendiri begitu internet kembali.
- **Dua perangkat mengubah data berbeda**: digabung, tidak ada yang hilang (mis. absensi di satu perangkat dan nilai di perangkat lain). Penghapusan ikut terbawa. Bila baris yang sama diubah di dua perangkat sekaligus, data dari perangkat yang sedang menggabungkan dipakai, dan jumlah kejadian ini tampil di Data & pengaturan. Kelas atau mapel bernama sama yang dibuat terpisah di dua perangkat digabung menjadi satu.
- **Pindah dari akun lokal**: setelah masuk dengan Google pertama kali, buka Data & pengaturan > *Salin data dari akun lokal lama* (butuh kata sandi akun lokal, hanya bila akun Google itu masih kosong).
- **Data lokal per akun**: `akun/<id>/penilaian.db` di folder data, lengkap dengan cadangan otomatis. Kata sandi akun lokal tidak pernah ikut dikirim ke Drive.
- Aplikasi versi lama menolak membuka data yang dibuat versi lebih baru dan menampilkan pesan *Perbarui aplikasi*.

Batas yang perlu diketahui: Google Drive tidak punya penguncian tulis, jadi bila dua perangkat mengunggah pada detik yang sama persis, salah satu bisa tertimpa pada putaran itu. Karena unggahan menunggu beberapa detik setelah perubahan dan dicek dulu sebelum menimpa, kejadian ini sangat jarang. Cadangan Excel dan salinan database otomatis tetap tersedia sebagai pengaman.

## Login dan keamanan akun

- (Akun lokal) Saat aplikasi pertama kali dibuka, Anda diminta **membuat akun** (nama pengguna + kata sandi, minimal 8 karakter). Setelah itu, setiap kali aplikasi dibuka wajib **masuk** dulu. Tombol **Keluar** ada di menu samping.
- Saat membuat akun, aplikasi memberi **kode pemulihan** (format `XXXX-XXXX-XXXX-XXXX`) yang hanya tampil sekali. Catat di tempat aman: kode ini satu-satunya cara masuk bila kata sandi lupa (**Lupa kata sandi?** di halaman masuk). Kode baru bisa dibuat di **Data & pengaturan > Keamanan akun**.
- Kata sandi dan kode pemulihan disimpan sebagai hash scrypt berpegaram, bukan teks asli.
- Semua rute data di server (`/api/*`) menolak permintaan tanpa sesi (HTTP 401). Hanya `ping`, `publik`, `login`, `daftar`, `logout`, dan `pulihkan` yang terbuka. Sesi memakai cookie `HttpOnly` + `SameSite=Strict`, berlaku 12 jam sejak aktivitas terakhir, dan hilang saat aplikasi ditutup.
- Lima kali salah sandi berturut-turut mengunci percobaan masuk sementara (30 detik, lalu makin lama hingga 15 menit).
- Mengganti kata sandi atau memulihkan akun mencabut sesi lain.
- **Logo dan nama sekolah**: unggah di **Data & pengaturan > Logo & identitas** (PNG/JPG/WEBP, otomatis dikecilkan). Tampil di halaman masuk dan menu samping.
- Akun, logo, dan nama sekolah disimpan di database yang sama, dan **tidak ikut terhapus** oleh "Hapus semua data". Cadangan Excel tidak berisi kata sandi.
- Catatan: file database di komputer tetap bisa disalin orang yang punya akses ke akun Windows Anda. Login melindungi aplikasi; untuk melindungi berkas itu sendiri, gunakan sandi akun Windows dan enkripsi disk (BitLocker).

## Lokasi data dan cadangan

Lokasi persisnya tertera di menu **Data & pengaturan** > **Cadangan data**. Di Windows biasanya `%APPDATA%\Pilar Guru\data` (untuk yang sudah memakai versi lama: `%APPDATA%\Penilaian Guru Mapel\data`):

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
