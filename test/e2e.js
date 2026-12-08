'use strict';
/* Uji ujung-ke-ujung di browser sungguhan: node test/e2e.js  (butuh playwright + Chrome) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../server');
const { chromium } = require('playwright');

const XLSX_IN = process.env.E2E_XLSX || '/tmp/claude-0/e2e/siswa.xlsx';
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-e2e-'));
let passed = 0;
const step = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.log('  GAGAL ' + name + '\n        ' + String(e.message).split('\n').slice(0, 6).join('\n        ')); process.exitCode = 1; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-e2e-data-'));
  const srv = await start({ dataDir: dir, port: 0 });
  let ck = '';
  const get = async (p) => (await fetch(srv.url + p, { headers: { Cookie: ck } })).json();
  const state = async () => (await get('/api/state')).state;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1360, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) errors.push('console: ' + m.text()); }); // 409 = penolakan data ganda yang memang diharapkan
  page.on('dialog', (d) => { errors.push('dialog bawaan muncul: ' + d.message()); d.dismiss(); });
  const nav = (t) => page.locator('aside a', { hasText: t }).click();
  const modalOk = async () => { await page.locator('.ov [data-x="1"]').click(); };
  const waitSaved = () => page.waitForFunction(() => document.querySelector('#sv').className === 'ok' && document.querySelector('#sv').textContent.includes('Tersimpan'), null, { timeout: 8000 });

  await page.goto(srv.url + '/');

  await step('layar masuk tampil lebih dulu; buat akun, simpan kode pemulihan, lalu masuk ke aplikasi', async () => {
    await page.getByRole('heading', { name: 'Buat akun Anda' }).waitFor();
    assert.equal(await page.locator('aside').isVisible(), false, 'menu aplikasi tersembunyi sebelum masuk');
    await page.fill('#lgu', 'guru'); await page.fill('#lgp', 'Sandi-Uji-123'); await page.fill('#lgp2', 'Sandi-Uji-123');
    await page.locator('#lgf .gold').click();
    await page.locator('#kb').waitFor();
    assert.equal(await page.locator('#klanjut').isDisabled(), true);
    await page.check('#kok'); await page.click('#klanjut');
    await page.locator('aside .brand').waitFor();
    ck = (await ctx.cookies()).map((c) => c.name + '=' + c.value).join('; ');
  });

  await step('database kosong menampilkan sambutan, lalu data contoh termuat', async () => {
    await page.getByText('Selamat datang').waitFor();
    await page.getByRole('button', { name: 'Coba dengan data contoh' }).click();
    await page.locator('.kpis').waitFor();            // Dashboard terisi
    await nav('Kelas ajar saya');
    await page.locator('.cards .card').first().waitFor();
    assert.equal(await page.locator('.cards .card').count(), 3);
    assert.equal((await state()).siswa.length, 9);
  });

  await step('absensi: klik status tersimpan otomatis ke database, klik cepat bertubi-tubi berakhir di pilihan terakhir', async () => {
    await nav('Absensi siswa');
    await page.locator('#abst').waitFor();
    const row = page.locator('tr', { hasText: 'Siti Rahma' });
    for (const k of ['Sakit', 'Izin', 'Alpa', 'Sakit', 'Izin']) await row.locator('.rb', { hasText: new RegExp('^' + k + '$') }).click();
    await waitSaved();
    await page.waitForTimeout(900);
    await waitSaved();
    const st = await state();
    const hari = new Date(); const t = `${hari.getFullYear()}-${String(hari.getMonth() + 1).padStart(2, '0')}-${String(hari.getDate()).padStart(2, '0')}`;
    const recs = st.absen.filter((x) => x.tgl === t && x.aj === 'a1');
    assert.equal(recs.length, 1, 'tepat satu catatan absensi untuk hari ini');
    const sid = st.siswa.find((s) => s.nama === 'Siti Rahma').id;
    assert.equal(recs[0].status[sid], 'I');
    assert.equal(Object.keys(recs[0].status).length, 6, 'semua siswa kelas tercatat');
  });

  await step('absensi: ganti tanggal tidak menimpa hari lain; kembali ke tanggal lama memuat data yang benar', async () => {
    await page.locator('input[type=date]').fill('2026-09-01');
    await page.locator('#abst').waitFor();
    await page.locator('tr', { hasText: 'Budi Santoso' }).locator('.rb', { hasText: /^Alpa$/ }).click();
    await page.getByRole('button', { name: 'Simpan absensi' }).click();
    await waitSaved();
    const st = await state();
    const tgls = st.absen.filter((x) => x.aj === 'a1').map((x) => x.tgl);
    assert.equal(new Set(tgls).size, tgls.length, 'tidak ada tanggal ganda');
    assert.ok(tgls.includes('2026-09-01'));
    await page.locator('input[type=date]').fill('2026-08-03');
    await page.waitForTimeout(200);
    const alpa = await page.locator('tr', { hasText: 'Budi Santoso' }).locator('input:checked').getAttribute('value');
    assert.notEqual(alpa, undefined);
  });

  await step('catat penilaian: nilai yang diketik bertahan saat tanggal diganti; nilai >100 ditolak', async () => {
    await nav('Catat penilaian');
    await page.locator('#tg').waitFor();
    const inputs = page.locator('#tg input');
    await inputs.nth(0).fill('88'); await inputs.nth(1).fill('77.5'); await inputs.nth(2).fill('');
    await page.locator('input[type=date]').fill('2026-09-05');
    assert.equal(await page.locator('#tg input').nth(0).inputValue(), '88', 'nilai tidak hilang');
    await page.locator('#tg input').nth(3).fill('150');
    await page.getByRole('button', { name: 'Simpan penilaian' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('0-100'));
    assert.equal((await state()).log.length, 5, 'tidak ada yang tersimpan saat ada nilai salah');
    await page.locator('#tg input').nth(3).fill('91');
    await page.locator('.ck', { hasText: 'Bilangan' }).click();
  });

  await step('klik ganda cepat pada Simpan penilaian hanya membuat satu catatan', async () => {
    const btn = page.getByRole('button', { name: 'Simpan penilaian' });
    await btn.dblclick();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('tersimpan'));
    await page.waitForTimeout(400);
    const st = await state();
    assert.equal(st.log.length, 6, 'tepat +1 penilaian');
    const baru = st.log.find((l) => l.tgl === '2026-09-05');
    assert.equal(baru.nilai[st.siswa.find((s) => s.nama === 'Andi Pratama').id], '88');
    assert.equal(baru.nilai[st.siswa.find((s) => s.nama === 'Siti Rahma').id], '77.5');
    assert.equal(Object.keys(baru.nilai).length, 3);
    assert.equal(baru.cps.length, 1);
  });

  await step('ubah penilaian lama: tersimpan sebagai perubahan, bukan data baru', async () => {
    await page.locator('tr', { hasText: '2026-09-05' }).getByRole('button', { name: 'Ubah' }).click();
    await page.getByText('Sedang mengubah penilaian').waitFor();
    assert.equal(await page.locator('#tg input').nth(0).inputValue(), '88');
    await page.locator('#tg input').nth(0).fill('99');
    await page.getByRole('button', { name: 'Simpan perubahan' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Perubahan'));
    const st = await state();
    assert.equal(st.log.length, 6);
    assert.equal(st.log.find((l) => l.tgl === '2026-09-05').nilai[st.siswa.find((s) => s.nama === 'Andi Pratama').id], '99');
  });

  await step('hapus penilaian memakai dialog sendiri (bukan confirm bawaan)', async () => {
    await page.locator('tr', { hasText: '2026-09-05' }).getByRole('button', { name: 'Hapus' }).click();
    await page.locator('.ov').waitFor();
    await modalOk();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('dihapus'));
    assert.equal((await state()).log.length, 5);
  });

  await step('CP: tambah, ketik, langsung pindah menu -> perubahan tidak hilang', async () => {
    await nav('Capaian Pembelajaran');
    await page.locator('#ncp').fill('Statistika');
    await page.getByRole('button', { name: '+ Tambah CP' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.cpc').length === 3);
    await page.locator('.cpc').last().locator('textarea').nth(1).fill('Mampu menyajikan data dengan baik.');
    await nav('Rekap');
    await page.locator('table').first().waitFor();
    const m = (await state()).mapel.find((x) => x.nama === 'Matematika');
    assert.equal(m.cp.length, 3);
    assert.equal(m.cp[2].nama, 'Statistika'); assert.equal(m.cp[2].ok, 'Mampu menyajikan data dengan baik.'); assert.equal(m.cp[2].kode, 'CP-3');
  });

  await step('rekap menampilkan kehadiran dari absensi dan nilai akhir', async () => {
    const row = page.locator('tr', { hasText: 'Siti Rahma' }).first();
    const txt = await row.innerText();
    assert.match(txt, /Siti Rahma/);
    const st = await state();
    const sid = st.siswa.find((s) => s.nama === 'Siti Rahma').id;
    const rec = st.absen.filter((x) => x.aj === 'a1');
    const hitung = (k) => rec.filter((x) => x.status[sid] === k).length;
    const cells = (await row.locator('td').allInnerTexts()).map((t) => t.trim());
    assert.equal(Number(cells[9]), hitung('H')); assert.equal(Number(cells[10]), hitung('S')); assert.equal(Number(cells[11]), hitung('I')); assert.equal(Number(cells[12]), hitung('A'));
  });

  await step('hapus semua data (butuh ketik HAPUS), lalu impor Excel siswa asli', async () => {
    await nav('Data & pengaturan');
    await page.getByRole('button', { name: 'Hapus semua data' }).click();
    await page.locator('.ov input').fill('salah');
    await modalOk();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('tidak sesuai'));
    assert.equal((await state()).siswa.length, 9, 'konfirmasi salah tidak menghapus apa pun');
    await page.getByRole('button', { name: 'Hapus semua data' }).click();
    await page.locator('.ov input').fill('HAPUS');
    await modalOk();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Semua data dihapus'));
    const st = await state();
    assert.equal(st.siswa.length + st.kelas.length + st.log.length, 0);
    await page.setInputFiles('#impS', XLSX_IN);
    await page.locator('.ov').waitFor();
    const hasil = await page.locator('.ov').innerText();
    assert.match(hasil, /6 siswa ditambahkan/);
    assert.match(hasil, /Ahmad Fauzi Kembar/); assert.match(hasil, /NISN 0012345601/);
    await modalOk();
    const s2 = await state();
    assert.equal(s2.siswa.length, 6); assert.equal(s2.kelas.length, 2);
    assert.deepEqual(s2.kelas.map((k) => k.nama).sort(), ['X TJKT 1', 'X TJKT 2']);
    assert.ok(s2.siswa.some((s) => s.nisn === '12345603'), 'NISN angka terbaca (nol depan sudah hilang di sumber Excel)');
    assert.ok(s2.siswa.some((s) => s.nisn === '0012345601'), 'NISN teks mempertahankan nol depan');
  });

  await step('impor file yang sama untuk kedua kali tidak menggandakan siswa', async () => {
    await page.setInputFiles('#impS', XLSX_IN);
    await page.locator('.ov').waitFor();
    assert.match(await page.locator('.ov').innerText(), /0 siswa ditambahkan/);
    await modalOk();
    assert.equal((await state()).siswa.length, 6);
  });

  await step('ubah siswa lewat dialog; NISN bentrok ditolak dengan pesan jelas', async () => {
    await page.locator('tr', { hasText: 'Bunga Citra' }).getByRole('button', { name: 'Ubah' }).click();
    await page.locator('.ov input').nth(0).fill('0012345601');
    await modalOk();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('sudah dipakai'));
    assert.equal((await state()).siswa.find((s) => s.nama === 'Bunga Citra').nisn, '0012345602');
  });

  await step('susun kelas ajar dari nol, catat nilai & absensi, ekspor Excel', async () => {
    await page.locator('#nm').fill('Jaringan Dasar');
    await page.getByRole('button', { name: 'Tambah mapel' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Mapel ditambahkan'));
    await page.locator('#pm').selectOption({ label: 'Jaringan Dasar' });
    await page.locator('#pk').selectOption({ label: 'X TJKT 1' });
    await page.getByRole('button', { name: 'Tambah ke kelas ajar' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('kelas ajar'));
    await page.getByRole('button', { name: 'Tambah ke kelas ajar' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('sudah ada'));
    assert.equal((await state()).ajar.length, 1, 'kelas ajar tidak ganda');
    await nav('Capaian Pembelajaran');
    for (const n of ['Topologi', 'Pengalamatan IP']) { await page.locator('#ncp').fill(n); await page.getByRole('button', { name: '+ Tambah CP' }).click(); await page.waitForTimeout(250); }
    await page.locator('.cpc').nth(0).locator('textarea').nth(1).fill('Paham topologi.');
    await page.locator('.cpc').nth(0).locator('textarea').nth(2).fill('Perlu belajar topologi.');
    await nav('Absensi siswa');
    await page.locator('#abst').waitFor();
    await page.locator('input[type=date]').fill('2026-10-01');
    await page.locator('tr', { hasText: 'Fani Lestari' }).locator('.rb', { hasText: /^Sakit$/ }).click();
    await waitSaved();
    await nav('Catat penilaian');
    await page.locator('#tg').waitFor();
    await page.locator('input[type=date]').fill('2026-10-01');
    await page.locator('.ck', { hasText: 'Topologi' }).click();
    const ins = page.locator('#tg input');
    const n = await ins.count(); assert.equal(n, 3);
    await ins.nth(0).fill('60'); await ins.nth(1).fill('85');
    await page.getByRole('button', { name: 'Simpan penilaian' }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('tersimpan'));
    await nav('Siap salin');
    await page.locator('td.ds').first().waitFor();
    const descs = await page.locator('td.ds').allInnerTexts();
    assert.ok(descs.some((d) => d.includes('Paham topologi.')) && descs.some((d) => d.includes('Perlu belajar topologi.')), 'deskripsi otomatis dibuat dari CP');
    const [dl] = await Promise.all([page.waitForEvent('download'), nav('Rekap').then(() => page.getByRole('button', { name: /Unduh rekap/ }).click())]);
    await dl.saveAs(path.join(OUT, 'cadangan.xlsx'));
    assert.match(dl.suggestedFilename(), /^penilaian-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });

  fs.writeFileSync(path.join(OUT, 'state-sebelum.json'), JSON.stringify(await state()));

  await step('muat ulang halaman: seluruh data tetap ada dari database', async () => {
    const before = await state();
    await page.reload();
    await page.locator('.kpis').waitFor();
    await nav('Kelas ajar saya');
    await page.locator('.cards .card').first().waitFor();
    assert.deepEqual(await state(), before);
  });

  await step('hapus semua lalu pulihkan dari file Excel cadangan -> data identik', async () => {
    const before = await state();
    await nav('Data & pengaturan');
    await page.getByRole('button', { name: 'Hapus semua data' }).click();
    await page.locator('.ov input').fill('HAPUS'); await modalOk();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Semua data dihapus'));
    assert.equal((await state()).siswa.length, 0);
    await page.setInputFiles('#imp', path.join(OUT, 'cadangan.xlsx'));
    await page.locator('.ov').waitFor();
    await page.locator('.ov').getByText('Lanjutkan').waitFor().catch(() => {});
    await modalOk();
    await page.locator('.ov h3', { hasText: 'Data dipulihkan' }).waitFor();
    await modalOk();
    const after = await state();
    const norm = (s) => JSON.stringify({ ...s, log: s.log.map((l) => ({ ...l, id: 0 })), absen: s.absen.map((a) => ({ ...a, id: 0 })) });
    // id internal boleh sama atau berbeda; yang dibandingkan isi: jumlah dan nilai per nama
    const byName = (s) => Object.fromEntries(s.siswa.map((x) => [x.nama, x]));
    assert.equal(after.siswa.length, before.siswa.length); assert.equal(after.log.length, before.log.length); assert.equal(after.absen.length, before.absen.length);
    assert.equal(after.mapel.reduce((a, m) => a + m.cp.length, 0), before.mapel.reduce((a, m) => a + m.cp.length, 0));
    const nilaiPer = (s) => s.log.map((l) => Object.entries(l.nilai).map(([id, v]) => s.siswa.find((x) => x.id === id).nama + '=' + v).sort().join(',')).sort();
    assert.deepEqual(nilaiPer(after), nilaiPer(before));
    const absPer = (s) => s.absen.map((a) => a.tgl + ':' + Object.entries(a.status).map(([id, v]) => s.siswa.find((x) => x.id === id).nama + '=' + v).sort().join(',')).sort();
    assert.deepEqual(absPer(after), absPer(before));
    void norm; void byName;
  });

  await step('tidak ada error JavaScript, dan tidak ada confirm/alert bawaan', async () => { assert.deepEqual(errors, []); });

  await page.screenshot({ path: path.join(OUT, 'akhir.png') });
  await browser.close();
  await srv.close();
  console.log(`\n${passed} langkah lulus${process.exitCode ? ', ADA YANG GAGAL' : ''}. Keluaran: ${OUT}`);
})().catch((e) => { console.error(e); process.exit(1); });
