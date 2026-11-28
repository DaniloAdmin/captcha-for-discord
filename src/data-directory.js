import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const captchaDataRoot = process.env.CAPTCHA_DATA_ROOT
  ? resolve(process.env.CAPTCHA_DATA_ROOT)
  : fileURLToPath(new URL('../', import.meta.url));
