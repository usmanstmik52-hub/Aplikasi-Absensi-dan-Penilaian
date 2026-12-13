'use strict';
/* Proses utama Electron: menjalankan server lokal (SQLite) lalu membuka jendela aplikasi. */
const { app, BrowserWindow, Menu, dialog, shell, safeStorage, ipcMain } = require('electron');
const path = require('node:path');
const { start } = require('./server');

const SELFTEST = process.argv.includes('--selftest');
let srv = null;
let win = null;
let quitting = false;

// Aplikasi ini dulu bernama "Penilaian Guru Mapel". Bila folder data lama sudah ada, tetap dipakai supaya data guru
// tidak terlihat hilang setelah nama diganti menjadi Pilar Guru (folder bawaan Electron mengikuti nama aplikasi).
if (!SELFTEST) {
  try {
    const lama = path.join(app.getPath('appData'), 'Penilaian Guru Mapel');
    if (require('node:fs').existsSync(path.join(lama, 'data'))) app.setPath('userData', lama);
  } catch { /* pakai folder bawaan */ }
}

if (!SELFTEST && !app.requestSingleInstanceLock()) {
  // Dua jendela yang menulis ke database sama bisa membingungkan, jadi hanya satu instans.
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(async () => {
    try {
      const dataDir = SELFTEST ? require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'pgm-selftest-')) : path.join(app.getPath('userData'), 'data');
      // Token Google disimpan terenkripsi memakai penyimpanan aman sistem (Windows DPAPI, macOS Keychain, Linux libsecret).
      const enkripsi = !SELFTEST && safeStorage.isEncryptionAvailable() ? {
        enc: (x) => 'e:' + safeStorage.encryptString(x).toString('base64'),
        dec: (x) => (String(x).startsWith('e:') ? safeStorage.decryptString(Buffer.from(String(x).slice(2), 'base64')) : Buffer.from(String(x).slice(2), 'base64').toString()),
      } : undefined;
      srv = await start({ dataDir, port: 0, enkripsi, ...(SELFTEST ? { google: null } : {}) });
      if (SELFTEST) return require('./selftest').run(srv, app);
      if (srv.warning) dialog.showMessageBoxSync({ type: 'warning', title: 'Pemulihan data', message: 'Data dipulihkan otomatis', detail: srv.warning });
      createWindow();
      siapkanPembaruan();
    } catch (e) {
      dialog.showErrorBox('Aplikasi gagal dimulai', String(e && e.message || e));
      app.exit(1);
    }
  });

  app.on('before-quit', (ev) => {
    if (quitting || !srv) return;
    ev.preventDefault();
    quitting = true;
    srv.close().finally(() => app.exit(0));
  });
  app.on('window-all-closed', () => app.quit());
}

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 980, minHeight: 600, backgroundColor: '#14100d', title: 'Pilar Guru', icon: path.join(__dirname, 'assets', 'icon.png'), show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  // Hanya halaman aplikasi sendiri yang boleh dibuka di jendela ini.
  const own = (u) => u.startsWith(srv.url + '/');
  win.webContents.on('will-navigate', (ev, u) => { if (!own(u)) { ev.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url) && !own(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('render-process-gone', (_e, d) => {
    dialog.showErrorBox('Tampilan berhenti', `Penyebab: ${d.reason}. Data aman di database; aplikasi dimulai ulang.`);
    app.relaunch(); app.quit();
  });
  win.webContents.session.on('will-download', (_e, item) => {
    item.once('done', (_ev, state) => {
      if (state === 'completed') dialog.showMessageBox(win, { type: 'info', message: 'File tersimpan', detail: item.getSavePath() });
      else if (state === 'interrupted') dialog.showErrorBox('Unduhan gagal', 'File tidak tersimpan. Coba lagi.');
    });
  });
  win.loadURL(srv.url + '/');
}

/* Pembaruan manual lewat GitHub Releases. Tidak ada unduhan/pemasangan otomatis: semua menunggu klik pengguna. */
function siapkanPembaruan() {
  if (!app.isPackaged) return; // saat dijalankan dari kode sumber (npm start) tidak ada pembaruan
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  let otomatis = false;
  const kirim = (x) => { if (win && !win.isDestroyed()) win.webContents.send('pembaruan:status', x); };
  autoUpdater.on('update-available', (i) => kirim({ s: 'baru', v: i.version, otomatis }));
  autoUpdater.on('update-not-available', () => { if (!otomatis) kirim({ s: 'tidak' }); });
  autoUpdater.on('download-progress', (p) => kirim({ s: 'unduh', p: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => kirim({ s: 'siap', v: i.version }));
  autoUpdater.on('error', (e) => { if (!otomatis) kirim({ s: 'gagal', m: 'tidak bisa menghubungi GitHub atau unduhan terputus. Periksa internet lalu coba lagi.' }); console.error('updater:', e && e.message); });
  const cek = (auto) => { otomatis = auto; autoUpdater.checkForUpdates().catch(() => {}); };
  ipcMain.on('pembaruan:cek', () => cek(false));
  ipcMain.on('pembaruan:unduh', () => { otomatis = false; autoUpdater.downloadUpdate().catch(() => kirim({ s: 'gagal', m: 'unduhan gagal. Coba lagi.' })); });
  ipcMain.on('pembaruan:pasang', () => autoUpdater.quitAndInstall(false, true));
  setTimeout(() => cek(true), 8000); // hanya memberi tahu bila ada versi baru, tidak mengunduh apa pun
}
