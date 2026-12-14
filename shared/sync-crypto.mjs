// shared/sync-crypto.mjs — 共享目录里只放密文
//
// 多设备同步（shared/sync.mjs）推到共享目录的原子和摘要是本人的原话和人名，不能明文放在云盘里：
// 一律 AES-256-GCM 加密，密钥在系统钥匙串里（第一次用时生成一个 32 字节的随机密钥存进去）。
// 另一台 Mac 要读，得有同一把钥匙：在本机导出、在那台机器上 `security add-generic-password -s chronicle.sync -a chronicle -w <钥匙>`。
//
// 文件格式（文本）：
//   CHRONICLE-ENC1 <明文的 sha256（十六进制）>
//   base64(iv(12 字节) | 密文 | tag(16 字节))
// 第二行的 sha 用来判断「共享目录里那份是不是已经是这个内容」，不用解密。
//
// 测试或没有钥匙串的环境：环境变量 CHRONICLE_SYNC_KEY（base64 的 32 字节）直接给钥匙。

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const MAGIC = 'CHRONICLE-ENC1';
const SERVICE = 'chronicle.sync';
const ACCOUNT = 'chronicle';
let cachedKey = null;

/** 钥匙：环境变量优先，其次系统钥匙串（没有就生成一个存进去）。拿不到抛错，调用方当作「同步不可用」。 */
export function syncKey() {
  if (process.env.CHRONICLE_SYNC_KEY) return keyFrom(process.env.CHRONICLE_SYNC_KEY);
  if (cachedKey) return cachedKey;
  if (process.platform !== 'darwin') throw new Error('NO_KEYCHAIN');
  const found = spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w'], { encoding: 'utf8' });
  let b64 = found.status === 0 ? String(found.stdout || '').trim() : '';
  if (!b64) {
    b64 = randomBytes(32).toString('base64');
    const added = spawnSync('security', ['add-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w', b64], { encoding: 'utf8' });
    if (added.status !== 0) throw new Error('KEYCHAIN_WRITE_FAILED');
  }
  cachedKey = keyFrom(b64);
  return cachedKey;
}

function keyFrom(b64) {
  const key = Buffer.from(String(b64 || '').trim(), 'base64');
  if (key.length !== 32) throw new Error('KEY_BAD');
  return key;
}

export const isEncrypted = (text) => String(text ?? '').startsWith(MAGIC);

/** 明文的 sha256（十六进制），写在密文第二行，用来比对内容有没有变。 */
export const digestOf = (plain) => createHash('sha256').update(String(plain ?? ''), 'utf8').digest('hex');

/** 明文 → 文件内容（带 MAGIC 和摘要两行头）。 */
export function encryptText(plain, key) {
  if (!key || key.length !== 32) throw new Error('KEY_BAD');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(String(plain ?? ''), 'utf8'), cipher.final()]);
  return `${MAGIC} ${digestOf(plain)}\n${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64')}\n`;
}

/** 文件内容 → 明文；不是密文（本机文件）原样返回；钥匙不对抛错。 */
export function decryptText(text, key = null) {
  const s = String(text ?? '');
  // 明文（本机文件）原样返回，不碰钥匙
  if (!s.startsWith(MAGIC)) return s;
  const k = key || syncKey();
  const b64 = s.slice(s.indexOf('\n') + 1).trim();
  const buf = Buffer.from(b64, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]).toString('utf8');
}

/** 密文文件头里的摘要；不是密文返回 null。 */
export function digestHeader(text) {
  const m = /^CHRONICLE-ENC1 ([0-9a-f]{64})/.exec(String(text ?? ''));
  return m ? m[1] : null;
}
