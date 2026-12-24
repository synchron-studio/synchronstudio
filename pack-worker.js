// Video-Engine (FFmpeg) für eigene Packs — läuft im Hintergrund, damit das Spiel nicht hängt.
// Benutzt dieselben Dateien wie der Szenen-Editor (editor/ffmpeg/). Angesteuert aus client.js.
let ff = null, log = [], mounts = 0;

onmessage = async ({ data: m }) => {
  try {
    if (m.type === "load") {
      const create = (await import(m.core)).default;
      ff = await create({ mainScriptUrlOrBlob: m.core + "#" + btoa(JSON.stringify({ wasmURL: m.wasm })) });
      ff.setLogger(({ message }) => {
        log.push(message);
        if (log.length > 400) log.splice(0, 200);
        const t = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
        if (t) postMessage({ type: "time", sec: +t[1] * 3600 + +t[2] * 60 + +t[3] });
      });
      return postMessage({ id: m.id });
    }
    // Dateien nur einhängen statt in den Arbeitsspeicher kopieren (Packs können hunderte MB haben)
    const dir = "/in" + (++mounts);
    ff.FS.mkdir(dir);
    ff.FS.mount(ff.FS.filesystems.WORKERFS, { blobs: m.files.map(f => ({ name: f.name, data: f.blob })) }, dir);
    log = [];
    let ret = 1, out = null;
    try {
      ff.setTimeout(-1);
      ff.exec(...m.args.map(a => a.replaceAll("@/", dir + "/")));
      ret = ff.ret;
      ff.reset();
      // Blob direkt aus dem Engine-Speicher: readFile() würde das ganze Video nochmal kopieren (Handys: Speicher voll)
      if (m.out) { try { const n = ff.FS.lookupPath(m.out).node; out = new Blob([n.contents.subarray(0, n.usedBytes)]); ff.FS.unlink(m.out); } catch { out = null; } }
    } finally {
      try { ff.FS.unmount(dir); ff.FS.rmdir(dir); } catch { }
    }
    postMessage({ id: m.id, ret, out, log: log.join("\n") });
  } catch (e) {
    postMessage({ id: m.id, error: String((e && e.message) || e) });
  }
};
