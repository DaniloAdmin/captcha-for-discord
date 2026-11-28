import { randomInt } from 'node:crypto';
import { createCanvas, Path2D } from '@napi-rs/canvas';
import { captchaTileSize as tileSize } from './captcha-settings.js';

export { loadCaptchaImages } from './captcha-settings.js';

const gutter = 5;
export const columns = 3;

// Номера на картинке будут выглядеть одинаково и на сервере без шрифтов.
const digitPaths = [
  'M -8 -12 L 1 -20 L 1 20 M -8 20 L 10 20',
  'M -11 -12 C -8 -26 12 -22 12 -10 C 12 -1 -1 5 -12 20 L 12 20',
  'M -10 -16 C -2 -24 12 -20 11 -9 C 10 -3 6 0 -1 0 C 6 0 12 4 12 10 C 12 23 -5 23 -11 16',
  'M 5 -20 L -13 6 L 14 6 M 6 -20 L 6 20',
  'M 11 -20 L -9 -20 L -11 -2 C -1 -10 12 -3 12 8 C 12 22 -4 23 -12 16',
  'M 9 -17 C -1 -26 -13 -15 -13 2 C -13 26 12 24 12 9 C 12 -4 -3 -7 -12 1',
  'M -12 -20 L 13 -20 L -5 20',
  'M 0 0 C -16 -6 -13 -21 0 -21 C 13 -21 16 -6 0 0 C -18 7 -15 21 0 21 C 15 21 18 7 0 0 Z',
  'M -9 17 C 1 26 13 15 13 -2 C 13 -26 -12 -24 -12 -9 C -12 4 3 7 12 -1',
].map((path) => new Path2D(path));

function sample(items, count) {
  const pool = [...items];
  for (let i = 0; i < count; i++) {
    const index = randomInt(i, pool.length);
    [pool[i], pool[index]] = [pool[index], pool[i]];
  }
  return pool.slice(0, count);
}

export function createCaptcha(images) {
  const tileCount = images.other.length >= 7 ? 9 : 6;
  const targetCount = randomInt(2, Math.min(4, images.matching.length) + 1);
  const tiles = sample([
    ...sample(images.matching, targetCount).map((tile) => ({ tile, correct: true })),
    ...sample(images.other, tileCount - targetCount).map((tile) => ({ tile, correct: false })),
  ], tileCount);
  const rows = tileCount / columns;
  const width = columns * tileSize + (columns - 1) * gutter;
  const height = rows * tileSize + (rows - 1) * gutter;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#11151c';
  ctx.fillRect(0, 0, width, height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const answer = new Set();
  for (const [index, { tile, correct }] of tiles.entries()) {
    const x = (index % columns) * (tileSize + gutter);
    const y = Math.floor(index / columns) * (tileSize + gutter);
    ctx.drawImage(tile, x, y);
    ctx.fillStyle = '#141822';
    ctx.beginPath();
    ctx.roundRect(x + 7, y + 7, 28, 28, 6);
    ctx.fill();
    ctx.save();
    ctx.translate(x + 21, y + 21);
    ctx.scale(0.40, 0.40);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.stroke(digitPaths[index]);
    ctx.restore();
    if (correct) answer.add(index + 1);
  }

  return { answer, image: canvas.toBuffer('image/png'), tileCount };
}
