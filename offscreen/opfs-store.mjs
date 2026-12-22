// ---------------------------------------------------------------------------
// OPFS storage sink.
//
// Implements the store contract the engine expects, backed by the Origin
// Private File System inside the offscreen document.
//
// Performance: every append used to open a fresh
// FileSystemWritableFileStream with `keepExistingData: true`, seek, write and
// close. Chromium copies the whole existing file into the swap file on every
// such open, so appending N chunks was O(N²) in disk I/O (measured: 8.7 s of
// pure store time for 50 MB in 256 KB pieces, vs 0.23 s with one handle). The
// hot path now goes through `opfs-writer.js`, a dedicated worker holding a
// FileSystemSyncAccessHandle that writes at an offset in place (~0.1 ms per
// chunk). The journal sidecar is maintained by that same worker, throttled.
//
// Layout:
//   <root>/<name>          the output bytes
//   <root>/<name>.meta     JSON { seq: ["init:url", 0, 1, 2, ...], size }
// ---------------------------------------------------------------------------

const META_SUFFIX = ".meta";

async function rootDir(rootName = "magpie") {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(rootName, { create: true });
}

function enc(text) {
  return new TextEncoder().encode(text);
}

function dec(bytes) {
  return new TextDecoder().decode(bytes);
}

/**
 * Read the sidecar metadata on the main thread (cold open, or after the sync
 * worker was unavailable). Missing/corrupt metadata degrades to empty.
 */
async function readMeta(dir, name) {
  try {
    const fh = await dir.getFileHandle(name + META_SUFFIX);
    const text = dec(new Uint8Array(await (await fh.getFile()).arrayBuffer()));
    const parsed = JSON.parse(text);
    return { seq: Array.isArray(parsed.seq) ? parsed.seq : [], size: Number(parsed.size) || 0 };
  } catch {
    return { seq: [], size: 0 };
  }
}

async function writeMeta(dir, name, meta) {
  const fh = await dir.getFileHandle(name + META_SUFFIX, { create: true });
  const w = await fh.createWritable();
  await w.write(enc(JSON.stringify(meta)));
  await w.close();
}

// ---------------------------------------------------------------------------
// Dedicated writer worker (FileSystemSyncAccessHandle)
// ---------------------------------------------------------------------------

const SYNC_WORKER_URL = new URL("./opfs-writer.js", import.meta.url);

let writer = null;
let writerBroken = false;

function getWriter() {
  if (writerBroken) return null;
  if (writer) return writer;
  try {
    const worker = new Worker(SYNC_WORKER_URL, { type: "module" });
    const pending = new Map();
    let seq = 0;
    worker.onmessage = (event) => {
      const msg = event.data || {};
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(msg.result);
    };
    worker.onerror = (event) => {
      writerBroken = true;
      const err = new Error((event && event.message) || "opfs-writer failed");
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      writer = null;
    };
    writer = {
      call(msg) {
        return new Promise((resolve, reject) => {
          const id = ++seq;
          pending.set(id, { resolve, reject });
          worker.postMessage({ ...msg, id });
        });
      },
    };
    return writer;
  } catch {
    writerBroken = true;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export function createOpfsStore(rootName = "magpie") {
  return {
    /**
     * @param {string} name  output file name inside the root directory
     */
    async open(name) {
      const dir = await rootDir(rootName);
      const meta = await readMeta(dir, name);

      let size = 0;
      try {
        const fh = await dir.getFileHandle(name);
        size = (await fh.getFile()).size;
      } catch {
        size = 0;
      }
      if (size < meta.size) {
        meta.size = size;
        await writeMeta(dir, name, meta);
      }
      const recordedSize = Math.min(meta.size, size);

      // Try the sync writer worker first: its open() reads the sidecar and the
      // data size in one round trip and holds the handle for the whole run.
      const w = getWriter();
      let sync = null;
      if (w) {
        try {
          const opened = await w.call({ op: "open", root: rootName, name });
          let seq = [];
          if (opened.metaText) {
            try {
              const parsed = JSON.parse(opened.metaText);
              if (Array.isArray(parsed.seq)) seq = parsed.seq;
            } catch {
              /* corrupt sidecar: start clean */
            }
          }
          const metaSize = Number.isFinite(Number(opened.metaSize)) ? Number(opened.metaSize) : 0;
          sync = {
            handle: opened.handle,
            size: opened.size,
            recordedSize: Math.min(opened.size, metaSize),
            seq,
          };
        } catch {
          sync = null;
        }
      }

      // Fallback (no sync worker): the original async-writable path. Slow, but
      // keeps the store working in environments without sync access handles
      // (the Node unit-test Filesystem shim is one of those).
      if (!sync) {
        return makeAsyncHandle(dir, name, meta, recordedSize);
      }

      const worker = w;
      let closed = false;
      let chain = Promise.resolve();
      const serial = (fn) => {
        const next = chain.then(fn, fn);
        chain = next.then(
          () => {},
          () => {}
        );
        return next;
      };

      const handle = {
        get size() {
          return sync.size;
        },

        /** Byte end of the last write the sidecar recorded. */
        get recordedSize() {
          return sync.recordedSize;
        },

        /** Bytes on disk past `recordedSize`, when a write was interrupted. */
        get unrecordedBytes() {
          return Math.max(0, sync.size - sync.recordedSize);
        },

        async writeAttachment(id, bytes) {
          await serial(async () => {
            if (closed) throw new Error("opfs-store: handle is closed");
            const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const res = await worker.call({
              op: "write",
              handle: sync.handle,
              offset: sync.size,
              bytes: buf,
              seqPush: id,
            });
            sync.size = Number(res && res.size) || sync.size + buf.length;
            sync.recordedSize = sync.size;
            sync.seq.push(id);
          });
        },

        async write(writeId, bytes) {
          await serial(async () => {
            if (closed) throw new Error("opfs-store: handle is closed");
            const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const res = await worker.call({
              op: "write",
              handle: sync.handle,
              offset: sync.size,
              bytes: buf,
              seqPush: writeId,
            });
            sync.size = Number(res && res.size) || sync.size + buf.length;
            sync.recordedSize = sync.size;
            sync.seq.push(writeId);
          });
        },

        async append(bytes) {
          await serial(async () => {
            if (closed) throw new Error("opfs-store: handle is closed");
            const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const res = await worker.call({
              op: "write",
              handle: sync.handle,
              offset: sync.size,
              bytes: buf,
              touchMeta: true,
            });
            sync.size = Number(res && res.size) || sync.size + buf.length;
            sync.recordedSize = sync.size;
          });
        },

        async truncate() {
          await handle.truncateTo(0);
        },

        async truncateTo(length) {
          await serial(async () => {
            if (closed) throw new Error("opfs-store: handle is closed");
            const keep = Math.max(0, Math.min(Number(length) || 0, sync.size));
            const resetSeq = keep < sync.recordedSize;
            const res = await worker.call({
              op: "truncate",
              handle: sync.handle,
              length: keep,
              resetSeq,
            });
            sync.size = Number(res && res.size) || keep;
            sync.recordedSize = sync.size;
            if (resetSeq) sync.seq = [];
          });
        },

        async readRange(start, end) {
          const fh = await dir.getFileHandle(name);
          const file = await fh.getFile();
          const slice = file.slice(start, end == null ? file.size : end);
          return new Uint8Array(await slice.arrayBuffer());
        },

        async readAll() {
          const fh = await dir.getFileHandle(name);
          const file = await fh.getFile();
          return new Uint8Array(await file.arrayBuffer());
        },

        /** The File object, for handing to URL.createObjectURL without reading. */
        async getFile() {
          // Sync-handle writes are already committed, so getFile sees them.
          const fh = await dir.getFileHandle(name);
          return fh.getFile();
        },

        async hasWrite(id) {
          return sync.seq.includes(id);
        },

        get sequence() {
          return sync.seq.slice();
        },

        async close() {
          await serial(async () => {
            if (closed) return;
            closed = true;
            try {
              await worker.call({ op: "close", handle: sync.handle });
            } catch {
              /* already closed */
            }
          });
        },
      };

      return handle;
    },

    async remove(name) {
      const w = getWriter();
      if (w) {
        try {
          await w.call({ op: "remove", root: rootName, name });
          return;
        } catch {
          /* fall through to the async path */
        }
      }
      const dir = await rootDir(rootName);
      for (const n of [name, name + META_SUFFIX]) {
        try {
          await dir.removeEntry(n);
        } catch {
          /* already gone */
        }
      }
    },

    async list() {
      const dir = await rootDir(rootName);
      const out = [];
      for await (const [n, h] of dir.entries()) {
        if (h.kind !== "file" || n.endsWith(META_SUFFIX)) continue;
        try {
          out.push({ name: n, size: (await h.getFile()).size });
        } catch {
          /* skip */
        }
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Async writable fallback (original semantics, used when the sync worker is
// unavailable — e.g. Node unit tests with a minimal Filesystem shim)
// ---------------------------------------------------------------------------

function makeAsyncHandle(dir, name, meta, initialRecorded) {
  let size = initialRecorded;
  let recordedSize = initialRecorded;
  let seq = meta.seq.slice();

  const appendBytes = async (bytes) => {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable({ keepExistingData: true });
    try {
      await w.seek(size);
      await w.write(bytes);
      return size + bytes.length;
    } finally {
      await w.close();
    }
  };

  let seqDirty = false;
  let metaTimer = 0;
  const flushMeta = async (immediate = false) => {
    if (immediate) {
      if (metaTimer) {
        clearTimeout(metaTimer);
        metaTimer = 0;
      }
      if (!seqDirty) return;
      seqDirty = false;
      await writeMeta(dir, name, { seq, size });
      return;
    }
    if (!seqDirty || metaTimer) return;
    metaTimer = setTimeout(() => {
      metaTimer = 0;
      if (!seqDirty) return;
      seqDirty = false;
      writeMeta(dir, name, { seq, size }).catch(() => {});
    }, 250);
    metaTimer.unref?.();
  };

  const handle = {
    get size() {
      return size;
    },
    get recordedSize() {
      return recordedSize;
    },
    get unrecordedBytes() {
      return Math.max(0, size - recordedSize);
    },
    async writeAttachment(id, bytes) {
      size = await appendBytes(bytes);
      recordedSize = size;
      seq.push(id);
      seqDirty = true;
      await flushMeta();
    },
    async write(writeId, bytes) {
      size = await appendBytes(bytes);
      recordedSize = size;
      seq.push(writeId);
      seqDirty = true;
      await flushMeta();
    },
    async append(bytes) {
      size = await appendBytes(bytes);
      recordedSize = size;
      await flushMeta();
    },
    async truncate() {
      await handle.truncateTo(0);
    },
    async truncateTo(length) {
      const keep = Math.max(0, Math.min(Number(length) || 0, size));
      const fh = await dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable({ keepExistingData: true });
      try {
        if (typeof w.truncate === "function") await w.truncate(keep);
        else await w.write({ type: "truncate", size: keep });
      } finally {
        await w.close();
      }
      if (keep < recordedSize) seq = [];
      size = keep;
      recordedSize = keep;
      await flushMeta();
    },
    async readRange(start, end) {
      const fh = await dir.getFileHandle(name);
      const file = await fh.getFile();
      const slice = file.slice(start, end == null ? file.size : end);
      return new Uint8Array(await slice.arrayBuffer());
    },
    async readAll() {
      const fh = await dir.getFileHandle(name);
      const file = await fh.getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    async getFile() {
      const fh = await dir.getFileHandle(name);
      return fh.getFile();
    },
    async hasWrite(id) {
      return seq.includes(id);
    },
    get sequence() {
      return seq.slice();
    },
    async close() {
      seqDirty = true;
      await flushMeta(true);
    },
  };
  return handle;
}
