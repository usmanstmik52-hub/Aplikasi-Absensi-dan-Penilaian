'use strict';
/* Proses utama Electron: menjalankan server lokal (SQLite) lalu membuka jendela aplikasi. */
const { app, BrowserWindow, Menu, dialog, shell, safeStorage } = require('electron');
const path = require('node:path');
const { start } = require('./server');

const SELFTEST = process.argv.includes('--selftest');
let srv = null;
let win = null;
let quitting = false;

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
    width: 1360, height: 860, minWidth: 980, minHeight: 600, backgroundColor: '#14100d', title: 'Penilaian Guru Mapel', show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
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
