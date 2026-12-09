// Makes every splash image from the intro animation (assets/patch-quest-intro.gif), so the phones'
// launch screens hand over to the web splash (src/splash.js) without a visible change:
//   public/splash/    the web splash: animated WebP (plays once), first and last frames
//   iOS launch image  the first frame, full height and centred over a darkened blur of itself: the
//                     launch screen fills the screen with it (aspect fill), exactly where the web
//                     splash then draws the same frame. Also written to assets/splash*.png.
//   Android           Android 12+ shows only the app icon on a colour (SPLASH_BG, set in
//                     res/values/splash.xml); the older-Android images are the icon on that colour.
// Run: npm run splash:assets -w apps/web (ios:assets and android:assets run it after capacitor-assets).

import sharp from 'sharp';
import { readdir, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = `${web}assets/patch-quest-intro.gif`;
const ICON = `${web}assets/icon-only.png`;
export const SPLASH_BG = '#120d09';   // also in res/values/splash.xml, the iOS launch screen, capacitor.config.json and index.html

const meta = await sharp(SOURCE, { animated: true }).metadata();
const frames = meta.pages;
const frame = i => sharp(SOURCE, { page: i }).flatten({ background: SPLASH_BG });

// --- Web ---
await mkdir(`${web}public/splash`, { recursive: true });
await sharp(SOURCE, { animated: true }).webp({ quality: 80, effort: 6, loop: 1 }).toFile(`${web}public/splash/patch-quest-intro.webp`);
await frame(0).jpeg({ quality: 85, progressive: true, mozjpeg: true }).toFile(`${web}public/splash/patch-quest-start.jpg`);
await frame(frames - 1).jpeg({ quality: 85, progressive: true, mozjpeg: true }).toFile(`${web}public/splash/patch-quest-end.jpg`);

// --- iOS: the first frame, full height, on a square ---
const SIDE = 2732;
const first = await frame(0).png().toBuffer();
const art = await sharp(first).resize({ height: SIDE, kernel: 'lanczos3' }).toBuffer();
const backdrop = await sharp(first).resize(SIDE, SIDE, { fit: 'cover' }).blur(60).modulate({ brightness: 0.55 }).toBuffer();
const square = await sharp(backdrop).composite([{ input: art, gravity: 'centre' }]).png().toBuffer();
const iosDir = `${web}ios/App/App/Assets.xcassets/Splash.imageset`;
for (const name of (await readdir(iosDir)).filter(f => f.endsWith('.png'))) await sharp(square).toFile(`${iosDir}/${name}`);
for (const name of ['splash.png', 'splash-dark.png']) await sharp(square).toFile(`${web}assets/${name}`);

// --- Android (before 12): the icon, rounded, centred on the splash colour ---
const resDir = `${web}android/app/src/main/res`;
for (const dir of (await readdir(resDir)).filter(d => d.startsWith('drawable'))) {
  const path = `${resDir}/${dir}/splash.png`;
  let size;
  try { size = await sharp(path).metadata(); } catch { continue; }
  const side = Math.round(Math.min(size.width, size.height) * 0.32);
  const radius = Math.round(side * 0.22);
  const mask = Buffer.from(`<svg width="${side}" height="${side}"><rect width="${side}" height="${side}" rx="${radius}" ry="${radius}"/></svg>`);
  const icon = await sharp(ICON).resize(side, side).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  await sharp({ create: { width: size.width, height: size.height, channels: 3, background: SPLASH_BG } })
    .composite([{ input: icon, gravity: 'centre' }]).png().toFile(path);
}

console.log(`Splash images made from ${frames} frames`);
