// Sadece siteler.json içindeki mağazalardan ürün toplar ve ../urunler.json dosyasını yazar.
import { chromium } from 'playwright';
import fs from 'node:fs';

const siteler = JSON.parse(fs.readFileSync(new URL('./siteler.json', import.meta.url), 'utf8'));
const CIKTI = new URL('../urunler.json', import.meta.url);
const HEDEF = 20;        // mağaza başına hedef ürün sayısı
const MAX_ZIYARET = 45;  // mağaza başına en fazla ürün sayfası
const MIN_FIYAT = 500;   // bundan ucuz ürünler (kılıf vb.) alınmaz
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const bekle = ms => new Promise(r => setTimeout(r, ms));
const rastgele = (a, b) => a + Math.random() * (b - a);
const karistir = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const alanTamam = (url, alan) => { try { const h = new URL(url).hostname.replace(/^www\./, ''); return h === alan || h.endsWith('.' + alan); } catch { return false; } };

async function robotsYasaklari(alan) {
  try {
    const r = await fetch(`https://www.${alan}/robots.txt`, { headers: { 'user-agent': UA } });
    if (!r.ok) return [];
    let genel = false; const yasak = [];
    for (const satir of (await r.text()).split(/\r?\n/)) {
      const l = satir.split('#')[0].trim(); const i = l.indexOf(':'); if (i < 0) continue;
      const k = l.slice(0, i).trim().toLowerCase(), v = l.slice(i + 1).trim();
      if (k === 'user-agent') genel = v === '*';
      else if (genel && k === 'disallow' && v && !/[*$]/.test(v)) yasak.push(v);
    }
    return yasak;
  } catch { return []; }
}
const izinli = (url, yasak) => { const u = new URL(url); const p = u.pathname + u.search; return !yasak.some(y => p.startsWith(y)); };

function fiyatSayi(v) {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').replace(/[^\d.,]/g, ''); if (!s) return NaN;
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return parseFloat(s);
}
function urunDugumleri(x, acc = []) {
  if (Array.isArray(x)) x.forEach(i => urunDugumleri(i, acc));
  else if (x && typeof x === 'object') {
    if ([].concat(x['@type'] || []).includes('Product')) acc.push(x);
    if (x['@graph']) urunDugumleri(x['@graph'], acc);
  }
  return acc;
}

async function urunOku(page, site, tarih) {
  const veri = await page.evaluate(() => {
    const m = n => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content;
    return {
      ld: [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent),
      ogBaslik: m('og:title'), ogResim: m('og:image'),
      metaFiyat: m('product:price:amount') || m('og:price:amount'),
      metaPara: m('product:price:currency') || m('og:price:currency')
    };
  });
  let ad, resim, fiyat;
  for (const t of veri.ld) {
    let j; try { j = JSON.parse(t); } catch { continue; }
    for (const n of urunDugumleri(j)) {
      for (const o of [].concat(n.offers || [])) {
        if (o.priceCurrency && o.priceCurrency !== 'TRY') continue;
        const f = fiyatSayi(o.price ?? o.lowPrice);
        if (f >= MIN_FIYAT && !fiyat) {
          fiyat = f; ad = n.name;
          const im = [].concat(n.image || [])[0]; resim = typeof im === 'object' ? im?.url : im;
        }
      }
    }
  }
  if (!fiyat && (!veri.metaPara || veri.metaPara === 'TRY')) {
    const f = fiyatSayi(veri.metaFiyat);
    if (f >= MIN_FIYAT) { fiyat = f; ad = veri.ogBaslik; resim = veri.ogResim; }
  }
  if (!fiyat || !ad) return null;
  if (!resim) resim = veri.ogResim;
  try { resim = resim ? new URL(resim, page.url()).href : ''; } catch { resim = ''; }
  const link = page.url().split('#')[0].split('?')[0];
  if (!alanTamam(link, site.alan)) return null;
  return { ad: String(ad).replace(/\s+/g, ' ').trim().slice(0, 140), fiyat: Math.round(fiyat), resim, link, kaynak: site.kaynak, tarih };
}

const eski = fs.existsSync(CIKTI) ? JSON.parse(fs.readFileSync(CIKTI, 'utf8')) : [];
const tarih = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ userAgent: UA, locale: 'tr-TR', timezoneId: 'Europe/Istanbul', viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();
const toplanan = [];

for (const site of siteler) {
  console.log(`\n=== ${site.kaynak} ===`);
  const yasak = await robotsYasaklari(site.alan);
  const desen = new RegExp(site.urunDeseni);
  const adaylar = new Set();

  for (const liste of site.listeler) {
    if (!izinli(liste, yasak)) { console.log(`robots.txt izin vermiyor, atlandı: ${liste}`); continue; }
    try {
      const r = await page.goto(liste, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await bekle(2500);
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 3000); await bekle(800); }
      const linkler = await page.$$eval('a[href]', as => as.map(a => a.href));
      let say = 0;
      for (const l of linkler) { const u = l.split('#')[0].split('?')[0]; if (desen.test(u) && alanTamam(u, site.alan)) { adaylar.add(u); say++; } }
      console.log(`${liste} -> HTTP ${r ? r.status() : '?'}, ${say} ürün linki bulundu`);
    } catch (e) { console.log(`${liste} -> hata: ${e.message.split('\n')[0]}`); }
    await bekle(rastgele(1500, 3000));
  }

  const yeni = []; let ziyaret = 0;
  for (const url of karistir([...adaylar])) {
    if (yeni.length >= HEDEF || ziyaret >= MAX_ZIYARET) break;
    if (!izinli(url, yasak)) continue;
    ziyaret++;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await bekle(1200);
      const u = await urunOku(page, site, tarih);
      if (u && !yeni.some(y => y.link === u.link)) { yeni.push(u); console.log(`  + ${u.ad} (${u.fiyat} TL)`); }
    } catch (e) { console.log(`  ! ${url} -> ${e.message.split('\n')[0]}`); }
    await bekle(rastgele(1500, 3500));
  }
  console.log(`${site.kaynak}: ${ziyaret} sayfa gezildi, ${yeni.length} ürün alındı`);
  toplanan.push(...yeni);
}
await browser.close();

// Bir mağaza bu sefer yeterli ürün veremediyse onun eski ürünleri korunur.
const cikti = [];
for (const site of siteler) {
  const yeni = toplanan.filter(u => u.kaynak === site.kaynak);
  if (yeni.length >= 5) cikti.push(...yeni);
  else {
    const kalan = eski.filter(u => u.kaynak === site.kaynak && !yeni.some(y => y.link === u.link));
    console.log(`${site.kaynak}: az ürün geldi (${yeni.length}), eski ${kalan.length} ürün korunuyor.`);
    cikti.push(...yeni, ...kalan);
  }
}
console.log(`\nToplam ${cikti.length} ürün yazılıyor.`);
if (!cikti.length) { console.error('Hiç ürün yok, dosya yazılmadı.'); process.exit(1); }
fs.writeFileSync(CIKTI, JSON.stringify(cikti, null, 2) + '\n');
