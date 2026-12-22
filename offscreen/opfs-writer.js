// ---------------------------------------------------------------------------
// OPFS sync writer worker.
//
// Chromium's async FileSystemWritableFileStream copies the whole existing file
// whenever it is opened with `keepExistingData: true`. The previous store did
// that on EVERY appended chunk (open -> seek -> write -> close), which made a
// download quadratic in size: appending 50 MB in 256 KB pieces took ~8.7 s of
// pure store time (measured in Chrome 159), and a direct MP4 with 64 KB stream
// chunks took even longer.
//
// A dedicated worker can hold a FileSystemSyncAccessHandle, which writes at an
// offset in place in ~0.1 ms with no copy-on-write. This worker owns the data
// file and its tiny JSON sidecar (the resume journal). Reads (`getFile`,
// `readRange`) still run on the main thread, which works while the sync handle
// is open.
//
// Sidecar writes are throttled (and always forced on flush/close) so a long
// stream with thousands of segments does not rewrite a growing journal on
// every append. A crash can only lose at most the last throttled window of
// journal entries; the engine treats unrecovered bytes as a torn tail and
// re-downloads the missing segments safely.
//
// Messages are correlated by `id`; every operation answers { id, result } or
// { id, error }.
// ---------------------------------------------------------------------------

const handles = new Map(); // numeric handle id -> { ah, mah, size, seq, dirty, lastMetaAt, name, root }
let nextHandle = 1;

const META_SUFFIX = ".meta";
const META_THROTTLE_MS = 120;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

async function dirFor(rootName) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(rootName, { create: true });
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

function writeMetaNow(h) {
  if (!h.dirty) return;
  h.dirty = false;
  h.lastMetaAt = Date.now();
  const bytes = encoder.encode(JSON.stringify({ seq: h.seq, size: h.size }));
  h.mah.truncate(0);
  if (bytes.length) h.mah.write(bytes, { at: 0 });
  h.mah.flush();
}

function scheduleMeta(h, force = false) {
  h.dirty = true;
  if (force || Date.now() - h.lastMetaAt >= META_THROTTLE_MS) {
    writeMetaNow(h);
  }
}

function closeHandle(h) {
  try {
    writeMetaNow(h);
  } catch {
    /* ignore */
  }
  try {
    h.ah.close();
  } catch {
    /* already closed */
  }
  try {
    h.mah.close();
  } catch {
    /* already closed */
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const id = msg.id;
  try {
    if (msg.op === "open") {
      const dir = await dirFor(msg.root);
      const fh = await dir.getFileHandle(msg.name, { create: true });
      const ah = await fh.createSyncAccessHandle();
      const mfh = await dir.getFileHandle(msg.name + META_SUFFIX, { create: true });
      const mah = await mfh.createSyncAccessHandle();
      const msize = mah.getSize();
      let metaText = "";
      if (msize > 0) {
        const buf = new Uint8Array(msize);
        mah.read(buf, { at: 0 });
        metaText = decoder.decode(buf);
      }
      let seq = [];
      let metaSize = 0;
      if (metaText) {
        try {
          const parsed = JSON.parse(metaText);
          if (Array.isArray(parsed.seq)) seq = parsed.seq;
          metaSize = Number(parsed.size) || 0;
        } catch {
          /* corrupt sidecar: start clean, the data size is the authority */
        }
      }
      const size = ah.getSize();
      if (size < metaSize) metaSize = size;
      const handle = nextHandle++;
      const h = {
        ah,
        mah,
        size,
        seq,
        dirty: false,
        lastMetaAt: 0,
        name: msg.name,
        root: msg.root,
        recordedSize: metaSize,
      };
      // If the sidecar claims more bytes than the file holds, clamp it.
      if (size < metaSize) {
        h.dirty = true;
        writeMetaNow(h);
      }
      handles.set(handle, h);
      self.postMessage({ id, result: { handle, size, metaText, metaSize } });
      return;
    }

    if (msg.op === "write") {
      const h = handles.get(msg.handle);
      if (!h) throw new Error("opfs-writer: handle is closed");
      const bytes = bytesOf(msg.bytes);
      const offset = Number(msg.offset) || 0;
      const written = h.ah.write(bytes, { at: offset });
      h.ah.flush();
      if (offset + written > h.size) h.size = offset + written;
      if (msg.seqPush !== undefined) h.seq.push(msg.seqPush);
      if (msg.resetSeq) h.seq = [];
      if (msg.seqPush !== undefined || msg.touchMeta !== false) scheduleMeta(h, false);
      self.postMessage({ id, result: { written, size: h.size } });
      return;
    }

    if (msg.op === "truncate") {
      const h = handles.get(msg.handle);
      if (!h) throw new Error("opfs-writer: handle is closed");
      const keep = Math.max(0, Number(msg.length) || 0);
      h.ah.truncate(keep);
      h.ah.flush();
      h.size = keep;
      if (msg.resetSeq) h.seq = [];
      scheduleMeta(h, false);
      self.postMessage({ id, result: { size: h.size } });
      return;
    }

    if (msg.op === "flush") {
      const h = handles.get(msg.handle);
      if (!h) throw new Error("opfs-writer: handle is closed");
      h.ah.flush();
      writeMetaNow(h);
      h.mah.flush();
      self.postMessage({ id, result: { size: h.size } });
      return;
    }

    if (msg.op === "close") {
      const h = handles.get(msg.handle);
      if (h) {
        closeHandle(h);
        handles.delete(msg.handle);
      }
      self.postMessage({ id, result: true });
      return;
    }

    if (msg.op === "remove") {
      for (const [key, h] of [...handles.entries()]) {
        if (h.root === msg.root && h.name === msg.name) {
          // Drop the journal on remove instead of writing it again.
          h.dirty = false;
          closeHandle(h);
          handles.delete(key);
        }
      }
      const dir = await dirFor(msg.root);
      for (const n of [msg.name, msg.name + META_SUFFIX]) {
        try {
          await dir.removeEntry(n);
        } catch {
          /* already gone */
        }
      }
      self.postMessage({ id, result: true });
      return;
    }

    throw new Error(`opfs-writer: unknown op ${msg.op}`);
  } catch (err) {
    self.postMessage({ id, error: (err && err.message) || String(err) });
  }
};
