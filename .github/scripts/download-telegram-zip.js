#!/usr/bin/env node
/**
 * download-telegram-zip.js — jalan DI JERO runner GitHub Actions.
 *
 * Modeu "GitHub Langsung": panel TEU ngundeur ZIP pisan (euweuh
 * GramJS di panel). Workflow ieu anu ngundeur ZIP ti Telegram ngaliwatan
 * MTProto (asup salaku bot), dipotong-potong sacara manual Api.upload.GetFile
 * (LAIN iterDownload — nyingkahan ragragna fileSize.add), nepi ka 300 MB.
 *
 * Env kudu    : TG_BOT_TOKEN, TG_API_ID, TG_API_HASH, TG_FILE_ID
 * Env pilihan : TG_FILE_SIZE, TG_CHAT_ID, TG_MESSAGE_ID, TG_USERNAME,
 *               ZIP_OUT (standar project.zip), TG_MODULES_DIR
 * Kredensial MOAL pernah dicitak ka log.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const MAX_ZIP_BYTES = 300 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadTelegram() {
  const dirs = [process.env.TG_MODULES_DIR, '/tmp/tgdl', process.cwd()].filter(Boolean);
  for (const d of dirs) {
    try {
      const req = createRequire(path.join(d, 'package.json'));
      return { telegram: req('telegram'), bigInt: req('big-integer') };
    } catch (_) {}
  }
  return { telegram: require('telegram'), bigInt: require('big-integer') };
}

/** Dekode RLE gaya tdlib file_id: 0x00 dituturkeun ku count = count byte enol. */
function rleDecode(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0 && i + 1 < buf.length) {
      const count = buf[i + 1];
      for (let j = 0; j < count; j++) out.push(0);
      i++;
    } else out.push(buf[i]);
  }
  return Buffer.from(out);
}

/**
 * Dekode file_id dokumén Bot API -> { typeId, dcId, fileReference, id, accessHash }.
 * Format tdlib: [type int32][dc int32][file_reference TL-string]
 *               [id int64][access_hash int64][subversion?][version]
 * id/accessHash dibalikeun salaku string désimal (aman > 2^53).
 */
function decodeFileId(fileId) {
  const raw = Buffer.from(String(fileId).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  let data = rleDecode(raw);
  if (data.length < 10) throw new Error('file_id terlalu pendek');
  const version = data[data.length - 1];
  data = data.subarray(0, version >= 4 ? data.length - 2 : data.length - 1);
  const typeId = data.readInt32LE(0) & ~(1 << 24) & ~(1 << 25);
  const dcId = data.readInt32LE(4);
  let off = 8;
  let fileReference = Buffer.alloc(0);
  // TL-string: len<254 -> 1 byte len; len==254 -> 3 byte len LE. Panambahan ka kalipatan 4.
  const first = data[off];
  let refLen, headerLen;
  if (first === 254) { refLen = data.readUIntLE(off + 1, 3); headerLen = 4; }
  else { refLen = first; headerLen = 1; }
  fileReference = Buffer.from(data.subarray(off + headerLen, off + headerLen + refLen));
  off += headerLen + refLen;
  off += (4 - ((headerLen + refLen) % 4)) % 4;
  if (data.length < off + 16) throw new Error('file_id tidak berisi id/access_hash dokumen');
  const id = data.readBigInt64LE(off).toString();
  const accessHash = data.readBigInt64LE(off + 8).toString();
  return { typeId, dcId, fileReference, id, accessHash };
}

async function downloadWithLocation(client, Api, bigInt, location, dcId, total, outPath) {
  let sender = null;
  try { sender = await client.getSender(dcId); } catch (_) {}
  const partPath = outPath + '.part';
  let offset = 0;
  try {
    const st = fs.statSync(partPath);
    offset = Math.floor(st.size / CHUNK_BYTES) * CHUNK_BYTES;
    if (offset > 0) fs.truncateSync(partPath, offset);
  } catch (_) {}
  const fd = fs.openSync(partPath, offset > 0 ? 'r+' : 'w');
  const started = Date.now();
  let lastLog = 0;
  try {
    while (total <= 0 || offset < total) {
      const req = new Api.upload.GetFile({
        location, offset: bigInt(offset), limit: CHUNK_BYTES,
      });
      let result;
      try {
        result = sender && typeof client.invokeWithSender === 'function'
          ? await client.invokeWithSender(req, sender)
          : await client.invoke(req);
      } catch (e) {
        const m = String((e && (e.errorMessage || e.message)) || '').match(/FILE_MIGRATE_(\d+)/);
        const newDc = (e && e.newDc) || (m && m[1]);
        if (newDc) { sender = await client.getSender(Number(newDc)); continue; }
        throw e;
      }
      if (result && result.className === 'upload.FileCdnRedirect') {
        throw new Error('CDN redirect tidak didukung untuk file ini');
      }
      const bytes = Buffer.from((result && result.bytes) || []);
      if (!bytes.length) break;
      fs.writeSync(fd, bytes, 0, bytes.length, offset);
      offset += bytes.length;
      const now = Date.now();
      if (now - lastLog >= 5000 || (total > 0 && offset >= total)) {
        lastLog = now;
        const mb = (offset / 1048576).toFixed(1);
        const tot = total > 0 ? '/' + (total / 1048576).toFixed(1) : '';
        const pct = total > 0 ? ' (' + Math.floor((offset / total) * 100) + '%)' : '';
        const mbps = (offset / 1048576 / Math.max(1, (now - started) / 1000)).toFixed(1);
        console.log('[runner-dl] GitHub Langsung unduh ZIP dari Telegram: ' + mb + tot + ' MB' + pct + ' · ' + mbps + ' MB/s');
      }
      if (bytes.length < CHUNK_BYTES) break;
    }
  } finally { fs.closeSync(fd); }
  if (total > 0 && offset < total) {
    throw new Error('Unduh ZIP di runner tidak lengkap: ' + (offset / 1048576).toFixed(1) +
      '/' + (total / 1048576).toFixed(1) + ' MB');
  }
  fs.renameSync(partPath, outPath);
  return offset;
}

async function main() {
  const botToken = process.env.TG_BOT_TOKEN || '';
  const apiId = Number(process.env.TG_API_ID || 0);
  const apiHash = process.env.TG_API_HASH || '';
  const fileId = process.env.TG_FILE_ID || '';
  const total = Number(process.env.TG_FILE_SIZE || 0);
  const outPath = process.env.ZIP_OUT || 'project.zip';
  if (!botToken || !apiId || !apiHash) {
    throw new Error('Kredensial runner kosong: isi secrets WEB2APK_BOT_TOKEN, WEB2APK_TG_API_ID, ' +
      'WEB2APK_TG_API_HASH di repo worker (Settings > Secrets and variables > Actions), ' +
      'atau isi config.telegram apiId/apiHash di panel agar tersinkron otomatis.');
  }
  if (!fileId) throw new Error('TG_FILE_ID kosong di payload dispatch.');
  if (total > MAX_ZIP_BYTES) throw new Error('ZIP melebihi batas mode GitHub Langsung 300 MB.');

  const { telegram, bigInt } = loadTelegram();
  const { TelegramClient, Api } = telegram;
  const { StringSession } = require2(telegram, 'sessions');
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 10, requestRetries: 8, timeout: 120, autoReconnect: true,
  });
  await client.start({ botAuthToken: botToken });
  console.log('[runner-dl] MTProto bot login OK di runner (panel tidak mengunduh ZIP)');

  let downloaded = 0;
  let lastErr = null;
  // Jalur 1: dekode file_id -> InputDocumentFileLocation (teu kudu éntitas obrolan).
  try {
    const doc = decodeFileId(fileId);
    console.log('[runner-dl] file_id ter-decode type=' + doc.typeId + ' dc=' + doc.dcId);
    const location = new Api.InputDocumentFileLocation({
      id: bigInt(doc.id),
      accessHash: bigInt(doc.accessHash),
      fileReference: doc.fileReference,
      thumbSize: '',
    });
    downloaded = await downloadWithLocation(client, Api, bigInt, location, doc.dcId, total, outPath);
  } catch (e) {
    lastErr = e;
    console.warn('[runner-dl] jalur file_id gagal:', e.message, '— coba jalur pesan chat');
  }
  // Jalur 2 (fallback): néangan pesen di dialog/obrolan tuluy undeur dokuménna.
  if (!downloaded) {
    const chatId = process.env.TG_CHAT_ID || '';
    const messageId = Number(process.env.TG_MESSAGE_ID || 0);
    const username = process.env.TG_USERNAME || '';
    if (!chatId || !messageId) throw lastErr || new Error('Unduh ZIP di runner gagal.');
    let entity = null;
    if (username) { try { entity = await client.getEntity(username); } catch (_) {} }
    if (!entity) {
      const dialogs = await client.getDialogs({ limit: 100 });
      const hit = (dialogs || []).find((d) => String(d.id) === String(chatId) ||
        String(d.entity && d.entity.id) === String(chatId).replace(/^-100/, ''));
      if (hit) entity = hit.entity;
    }
    if (!entity) throw new Error('Chat pengirim ZIP tidak ditemukan di dialog bot (runner).');
    const msgs = await client.getMessages(entity, { ids: [messageId] });
    const msg = Array.isArray(msgs) ? msgs[0] : msgs;
    if (!msg || !msg.media || !msg.media.document) throw new Error('Dokumen ZIP tidak ditemukan pada pesan.');
    const { utils } = telegram;
    const info = utils.getFileInfo(msg.media);
    downloaded = await downloadWithLocation(client, Api, bigInt, info.location, info.dcId, total, outPath);
  }

  const st = fs.statSync(outPath);
  const head = Buffer.alloc(2);
  const fd = fs.openSync(outPath, 'r');
  fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd);
  if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error('File hasil unduh runner bukan ZIP valid (header PK hilang).');
  if (total > 0 && st.size !== total) {
    console.warn('[runner-dl] ukuran hasil ' + st.size + ' != payload ' + total);
  }
  console.log('[runner-dl] Selesai: project.zip ' + (st.size / 1048576).toFixed(1) + ' MB terunduh DI RUNNER GitHub');
  await client.disconnect().catch(() => {});
}

function require2(telegram, _sub) {
  // StringSession diékspor ti 'telegram/sessions'; dipilari tina lokasi pakét anu sarua.
  const dirs = [process.env.TG_MODULES_DIR, '/tmp/tgdl', process.cwd()].filter(Boolean);
  for (const d of dirs) {
    try { return createRequire(path.join(d, 'package.json'))('telegram/sessions'); } catch (_) {}
  }
  return require('telegram/sessions');
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => {
    console.error('::error::Unduh ZIP di runner GitHub gagal: ' + String(e && e.message || e).slice(0, 400));
    process.exit(1);
  });
}
module.exports = { decodeFileId, rleDecode, downloadWithLocation, MAX_ZIP_BYTES };
