// Протокол DaSync: сопряжение по одноразовому QR и подпись каждого запроса.
// Чистая логика без привязки к платформе, поэтому её можно тестировать на Node.
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { demoCall } from './demo';

export type Creds = { base: string; devid: string; k: string };
export type Deps = {
  fetch: typeof fetch;
  rng: (n: number) => Uint8Array;
};

export const hmacHex = (keyHex: string, msg: string): string =>
  bytesToHex(hmac(sha256, hexToBytes(keyHex), utf8ToBytes(msg)));
export const sha256Hex = (data: string): string => bytesToHex(sha256(utf8ToBytes(data)));

export type ErrorKind =
  | 'auth' | 'denied' | 'blocked' | 'network' | 'paused' | 'locked' | 'server' | 'code' | 'timeout' | 'rejected';

export class ApiError extends Error {
  kind: ErrorKind;
  detail?: { cap?: string; title?: string };
  constructor(kind: ErrorKind, message: string, detail?: { cap?: string; title?: string }) {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}

// --- base64 и UTF-8 написаны вручную: в React Native нет гарантии, что atob и TextDecoder есть ---
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export function b64encode(u: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  for (; i + 2 < u.length; i += 3) {
    const n = (u[i] << 16) | (u[i + 1] << 8) | u[i + 2];
    out.push(B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]);
  }
  if (i < u.length) {
    const two = i + 1 < u.length;
    const n = (u[i] << 16) | ((two ? u[i + 1] : 0) << 8);
    out.push(B64[n >> 18] + B64[(n >> 12) & 63] + (two ? B64[(n >> 6) & 63] : '=') + '=');
  }
  return out.join('');
}
const B64L = (() => {
  const t = new Uint8Array(128);
  for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();
export function b64decode(str: string): Uint8Array {
  const s = str.replace(/[^A-Za-z0-9+/=]/g, '');
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const n = (B64L[s.charCodeAt(i)] << 18) | (B64L[s.charCodeAt(i + 1)] << 12) | (B64L[s.charCodeAt(i + 2)] << 6) | B64L[s.charCodeAt(i + 3)];
    if (o < out.length) out[o++] = n >> 16;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}
export function utf8Decode(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; ) {
    const c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c < 0xe0) s += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    else if (c < 0xf0) { s += String.fromCharCode(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f)); }
    else {
      const cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      s += String.fromCodePoint(cp);
    }
  }
  return s;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function timedFetch(f: typeof fetch, url: string, init: RequestInit, ms = 6000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await f(url, { ...init, signal: ctl.signal });
  } catch {
    throw new ApiError('network', 'Нет связи с ноутбуком');
  } finally {
    clearTimeout(t);
  }
}

/** Разбирает ссылку из QR: http://192.168.1.5:8765/#p=<32 hex> */
export function parsePairLink(text: string): { base: string; secret: string } | null {
  const m = text.trim().match(/^(https?:\/\/[^\s/#]+)\/?#p=([0-9a-f]{32})/i);
  return m ? { base: m[1], secret: m[2].toLowerCase() } : null;
}

export type PairPhase = 'checking' | 'waiting';

export async function pair(
  base: string,
  secret: string,
  deps: Deps,
  onPhase?: (p: PairPhase) => void,
  pollMs = 2000,
): Promise<Creds> {
  const devid = bytesToHex(deps.rng(16));
  const cn = bytesToHex(deps.rng(16));
  onPhase?.('checking');
  const r = await timedFetch(deps.fetch, base + '/pair/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ devid, cn, proof: hmacHex(secret, `pair1|${devid}|${cn}`) }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (r.status === 401) throw new ApiError('code', 'QR устарел: он живёт 2 минуты и работает один раз. Обнови QR на ноутбуке.');
  if (r.status === 403) throw new ApiError(j.error === 'blocked' ? 'blocked' : 'network', j.error === 'blocked' ? 'Ноутбук заблокировал это устройство.' : 'Подключаться можно только из домашней сети.');
  if (r.status === 429) throw new ApiError('locked', 'Слишком много попыток. Подожди минуту.');
  if (r.status === 503) throw new ApiError('paused', 'DaSync на ноутбуке стоит на паузе.');
  if (!r.ok || !j.sn) throw new ApiError('server', 'Ноутбук ответил неожиданно. Попробуй ещё раз.');

  // Ключ вычисляется на обеих сторонах из секрета из QR и по сети не передаётся.
  const k = hmacHex(secret, `key|${devid}|${cn}|${j.sn}`);
  onPhase?.('waiting');
  for (let i = 0; i < 150; i++) {
    await sleep(pollMs);
    let sj: any;
    try {
      const sr = await timedFetch(deps.fetch, base + '/pair/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ devid, mac: hmacHex(k, `status|${devid}`) }),
      });
      sj = await sr.json();
    } catch {
      continue;
    }
    if (sj.status === 'approved') {
      if (sj.mac !== hmacHex(k, `approved|${devid}|${j.sn}`)) {
        throw new ApiError('auth', 'Ответ ноутбука не прошёл проверку. Подключение отменено.');
      }
      return { base, devid, k };
    }
    if (sj.status === 'denied') throw new ApiError('rejected', 'Ноутбук отклонил подключение.');
    if (sj.status === 'none') break;
  }
  throw new ApiError('timeout', 'Запрос не подтвердили на ноутбуке.');
}

export class Client {
  creds: Creds;
  skew = 0;
  private deps: Deps;
  private keys: { c2s: Uint8Array; s2c: Uint8Array } | null = null;

  constructor(creds: Creds, deps: Deps) {
    this.creds = creds;
    this.deps = deps;
  }

  get base(): string {
    return this.creds.base;
  }

  /** Демо-режим: ноутбука нет, ответы изображает приложение. */
  get isDemo(): boolean {
    return this.creds.base === 'demo';
  }

  setBase(base: string) {
    this.creds = { ...this.creds, base };
  }

  /** Ключи канала: по одному на направление, из ключа устройства (HKDF-SHA256). */
  private channel() {
    if (!this.keys) {
      const k = hexToBytes(this.creds.k);
      const salt = utf8ToBytes('dasync-v2');
      this.keys = {
        c2s: hkdf(sha256, k, salt, utf8ToBytes('c2s'), 32),
        s2c: hkdf(sha256, k, salt, utf8ToBytes('s2c'), 32),
      };
    }
    return this.keys;
  }

  private sign(method: string, path: string, bodyHash: string) {
    const ts = Math.floor(Date.now() / 1000 + this.skew);
    const nonce = bytesToHex(this.deps.rng(8));
    return {
      'X-Dev': this.creds.devid,
      'X-Ts': String(ts),
      'X-Nonce': nonce,
      'X-Sig': hmacHex(this.creds.k, `${method}\n${path}\n${ts}\n${nonce}\n${bodyHash}`),
    };
  }

  private syncClock(r: Response) {
    const n = r.headers.get('X-Now');
    if (n) this.skew = Number(n) - Date.now() / 1000;
  }

  /**
   * Запрос к ноутбуку по шифрованному каналу (ChaCha20-Poly1305).
   * Тело и ответ зашифрованы, адрес устройства, время и направление входят в проверяемые данные.
   */
  async call<T = any>(body: Record<string, unknown>): Promise<T> {
    if (this.isDemo) {
      await sleep(40);
      return demoCall(body) as T;
    }
    const plain = utf8ToBytes(JSON.stringify(body));
    const keys = this.channel();
    const devid = this.creds.devid;
    for (let n = 0; n < 2; n++) {
      const ts = Math.floor(Date.now() / 1000 + this.skew);
      const nonce = this.deps.rng(12);
      const ct = chacha20poly1305(keys.c2s, nonce, utf8ToBytes(`DS2|c2s|POST|/api/v2|${devid}|${ts}`)).encrypt(plain);
      const msg = new Uint8Array(12 + ct.length);
      msg.set(nonce);
      msg.set(ct, 12);
      const r = await timedFetch(this.deps.fetch, this.creds.base + '/api/v2', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'X-Dev': devid, 'X-Ts': String(ts) },
        body: b64encode(msg),
      });
      this.syncClock(r);
      let j: any;
      if ((r.headers.get('content-type') ?? '').includes('text/plain')) {
        try {
          const buf = b64decode(await r.text());
          const aad = utf8ToBytes(`DS2|s2c|${devid}|${bytesToHex(nonce)}|${r.status}`);
          j = JSON.parse(utf8Decode(chacha20poly1305(keys.s2c, buf.slice(0, 12), aad).decrypt(buf.slice(12))));
        } catch {
          throw new ApiError('auth', 'Ответ ноутбука не прошёл проверку безопасности. Подключение разорвано.');
        }
      } else {
        j = await r.json().catch(() => ({}));
      }
      if (r.ok) return j as T;
      if (r.status === 401) {
        if (j.error === 'ts' && n === 0) continue; // часы разошлись: подстроились по X-Now, пробуем ещё раз
        throw new ApiError('auth', 'Ноутбук не узнал это устройство. Подключи его заново.');
      }
      if (r.status === 426) throw new ApiError('server', 'Обнови DaSync на ноутбуке до последней версии.');
      if (r.status === 429) throw new ApiError('locked', 'Слишком много попыток. Подожди полминуты.');
      if (r.status === 403) {
        if (j.error === 'denied') {
          throw new ApiError('denied', `Нет разрешения: ${j.title ?? j.cap}. Включи в DaSync на ноуте → Устройства.`, { cap: j.cap, title: j.title });
        }
        if (j.error === 'blocked') throw new ApiError('blocked', 'Ноутбук заблокировал это устройство.');
        throw new ApiError('network', 'Ноутбук принимает подключения только из домашней сети.');
      }
      if (r.status === 503) throw new ApiError('paused', 'DaSync на ноутбуке на паузе.');
      throw new ApiError('server', 'Ошибка на стороне ноутбука.');
    }
    throw new ApiError('auth', 'Не удалось отправить запрос.');
  }

  /** Адрес и подписанные заголовки для загрузки файла на ноутбук (тело запроса = сам файл). */
  signUpload(fileName: string, size: number): { url: string; headers: Record<string, string> } {
    const fn = encodeURIComponent(fileName);
    return {
      url: this.creds.base + '/upload',
      headers: { ...this.sign('POST', '/upload', sha256Hex(`${fn}|${size}`)), 'X-Filename': fn },
    };
  }

  /** Ссылка на скачивание файла, действует 5 минут. */
  signedFileUrl(name: string): string {
    const exp = Math.floor(Date.now() / 1000 + this.skew) + 300;
    const sig = hmacHex(this.creds.k, `GET\n/f/${name}\n${exp}`);
    return `${this.creds.base}/f/${encodeURIComponent(name)}?d=${this.creds.devid}&exp=${exp}&sig=${sig}`;
  }
}
