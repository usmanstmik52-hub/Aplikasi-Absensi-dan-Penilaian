'use strict';
/* Uji mandiri di dalam Electron: electron . --selftest. Memastikan server, SQLite, dan halaman berjalan di runtime Electron. */
const { BrowserWindow } = require('electron');

async function run(srv, app) {
  const fail = async (m) => { console.error('SELFTEST GAGAL: ' + m); await srv.close(); app.exit(1); };
  try {
    let cookie = '';
    const call = async (m, p, b) => {
      const r = await fetch(srv.url + p, { method: m, headers: { 'X-PGM': '1', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) });
      const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      return r.json();
    };
    // gerbang login: tanpa sesi, data ditolak dan halaman menampilkan layar masuk
    const tanpa = await fetch(srv.url + '/api/state');
    if (tanpa.status !== 401) return fail('API data harus menolak permintaan tanpa sesi, status: ' + tanpa.status);
    const w0 = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    await w0.loadURL(srv.url + '/');
    await w0.webContents.executeJavaScript("new Promise(r=>setTimeout(r,500))");
    if (!(await w0.webContents.executeJavaScript("!!document.querySelector('#lg h2') && !document.querySelector('#lg').hidden"))) return fail('layar masuk tidak tampil');
    w0.destroy();
    const reg = await call('POST', '/api/daftar', { nama: 'guru', sandi: 'Sandi-Uji-123' });
    if (!reg.ok) return fail('daftar akun gagal: ' + reg.error);
    const r = await call('POST', '/api/demo');
    if (!r.ok || r.state.siswa.length !== 9) return fail('data contoh tidak termuat');
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    const [name, value] = cookie.split('=');
    await win.webContents.session.cookies.set({ url: srv.url, name, value, httpOnly: true });
    await win.loadURL(srv.url + '/');
    await win.webContents.executeJavaScript("new Promise(r=>setTimeout(r,800))");
    const title = await win.webContents.executeJavaScript('document.title');
    const rows = await win.webContents.executeJavaScript("document.querySelectorAll('.card').length");
    if (!/Penilaian Guru/i.test(title)) return fail('judul halaman salah: ' + title);
    if (rows < 1) return fail('halaman tidak menampilkan kartu kelas');
    console.log(`SELFTEST OK (electron ${process.versions.electron}, node ${process.versions.node}, mesin ${srv.engine})`);
    await srv.close();
    app.exit(0);
  } catch (e) { await fail(e.stack || e.message); }
}
module.exports = { run };
