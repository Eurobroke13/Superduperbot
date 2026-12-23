// Keeps downloaded price history between research runs. Needs a Railway volume on
// the research service (Railway then sets RAILWAY_VOLUME_MOUNT_PATH by itself).
// Without one everything still works, only the download starts from zero.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export function openStore(root = process.env.RESEARCH_STORE || process.env.RAILWAY_VOLUME_MOUNT_PATH, log = console.log) {
  let dir = root ? path.join(root, "research-v1") : null;
  if (dir) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { log(`Storage not usable (${err.message}): downloading everything`); dir = null; }
  }
  const file = (key) => path.join(dir, `${key.replace(/[^\w.-]/g, "_")}.gz`);
  return {
    on: !!dir,
    /** Buffer or null. A damaged file counts as missing. */
    get(key) {
      if (!dir) return null;
      try { return zlib.gunzipSync(fs.readFileSync(file(key))); } catch { return null; }
    },
    set(key, buffer) {
      if (!dir) return;
      const to = file(key), tmp = `${to}.tmp`;
      try {
        fs.writeFileSync(tmp, zlib.gzipSync(buffer, { level: 4 }));
        fs.renameSync(tmp, to); // a run killed halfway never leaves half a file
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
        log(`Storage stopped (${err.message}): the rest of this run is not kept`);
        dir = null;
      }
    },
    getJson(key) { const b = this.get(key); try { return b && JSON.parse(b.toString()); } catch { return null; } },
    setJson(key, value) { this.set(key, Buffer.from(JSON.stringify(value))); }
  };
}
