// Terrain store: per-column surface HEIGHT (for relief shading) + BLOCK COLOR
// index (the surface block, decoded from subchunks). Sized + centered at init();
// served by viewport (downsampled(bbox)). Height + colors persist to separate
// gz files so older height-only saves still load (colors just start empty).
//
// createStore(opts) returns an independent store so we can run one per dimension
// (overworld + nether), each with its own backing files and sea level.
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const FLOOR = -64, CEIL = 320, SPAN = CEIL - FLOOR, SENT = -32768

function createStore (opts) {
  opts = opts || {}
  const BIN = path.join(__dirname, opts.binFile || 'terrain.bin.gz')   // heights (Int16)
  const COL = path.join(__dirname, opts.colFile || 'terrain.col.gz')   // block-color indices (Uint8)
  const SEA = (opts.sea != null) ? opts.sea : 63

  let R = 1100, W = 2 * R, ORIGIN_X = -R, ORIGIN_Z = -R
  let heights = new Int16Array(0)
  let colors = new Uint8Array(0)
  let known = 0
  let kminx = 1e9, kmaxx = -1e9, kminz = 1e9, kmaxz = -1e9 // known-cell bounds (grid coords)

  function init (half, cx, cz) {
    R = Math.max(256, Math.round(half || 1100))
    W = 2 * R
    ORIGIN_X = Math.round(cx || 0) - R
    ORIGIN_Z = Math.round(cz || 0) - R
    heights = new Int16Array(W * W).fill(SENT)
    colors = new Uint8Array(W * W)
    known = 0; kminx = 1e9; kmaxx = -1e9; kminz = 1e9; kmaxz = -1e9
  }

  // Keep the MAX height per column (a stray flat placeholder can't lower real land);
  // the stored color follows whichever surface is highest. c=0 leaves color as-is.
  function setColumn (wx, wz, y, c) {
    const gx = wx - ORIGIN_X, gz = wz - ORIGIN_Z
    if (gx < 0 || gz < 0 || gx >= W || gz >= W) return
    const i = gz * W + gx
    if (heights[i] === SENT) {
      known++
      heights[i] = y; if (c) colors[i] = c
      if (gx < kminx) kminx = gx; if (gx > kmaxx) kmaxx = gx
      if (gz < kminz) kminz = gz; if (gz > kmaxz) kmaxz = gz
    } else if (y > heights[i]) { heights[i] = y; if (c) colors[i] = c } // higher surface
    else if (y === heights[i] && c) { colors[i] = c } // same surface: fill in its color
  }
  function setHeight (wx, wz, y) { setColumn(wx, wz, y, 0) }

  function knownCount () { return known }

  function rescanBounds () {
    known = 0; kminx = 1e9; kmaxx = -1e9; kminz = 1e9; kmaxz = -1e9
    for (let z = 0; z < W; z++) {
      const row = z * W
      for (let x = 0; x < W; x++) {
        if (heights[row + x] !== SENT) {
          known++
          if (x < kminx) kminx = x; if (x > kmaxx) kmaxx = x
          if (z < kminz) kminz = z; if (z > kmaxz) kmaxz = z
        }
      }
    }
  }

  function load () {
    let ok = 0
    try {
      const b = zlib.gunzipSync(fs.readFileSync(BIN))
      const a = new Int16Array(b.buffer, b.byteOffset, Math.floor(b.length / 2))
      if (a.length === heights.length) { heights.set(a); rescanBounds(); ok = known }
    } catch (_) {}
    try {
      const cb = zlib.gunzipSync(fs.readFileSync(COL))
      if (cb.length === colors.length) colors.set(new Uint8Array(cb.buffer, cb.byteOffset, cb.length))
    } catch (_) {}
    return ok
  }

  let saving = false
  function save () { // async, non-blocking (the grid can be multi-GB)
    if (saving) return
    saving = true
    try {
      zlib.gzip(Buffer.from(heights.buffer, 0, heights.length * 2), { level: 6 }, (e1, hz) => {
        if (!e1) fs.writeFile(BIN, hz, () => {})
        zlib.gzip(Buffer.from(colors.buffer, 0, colors.length), { level: 6 }, (e2, cz) => {
          if (!e2) fs.writeFile(COL, cz, () => { saving = false })
          else saving = false
        })
      })
    } catch (_) { saving = false }
  }
  function saveSync () {
    try {
      fs.writeFileSync(BIN, zlib.gzipSync(Buffer.from(heights.buffer, 0, heights.length * 2), { level: 6 }))
      fs.writeFileSync(COL, zlib.gzipSync(Buffer.from(colors.buffer, 0, colors.length), { level: 6 }))
    } catch (_) {}
  }

  function empty () { return { originX: ORIGIN_X, originZ: ORIGIN_Z, step: 1, w: 0, h: 0, floor: FLOOR, span: SPAN, sea: SEA, known, data: '', cdata: '' } }

  // Export a region (world bbox, or full known area) downsampled to <= maxCells.
  // Returns quantized heights (data) AND block-color indices (cdata); both Uint8,
  // 0 = unknown. The color is taken from the max-height sample in each cell.
  function downsampled (q) {
    q = q || {}
    const maxCells = q.maxCells || 1000000
    let minx, maxx, minz, maxz
    if (q.x0 != null && q.x1 != null && q.z0 != null && q.z1 != null) {
      minx = Math.max(0, Math.floor(q.x0) - ORIGIN_X)
      maxx = Math.min(W - 1, Math.ceil(q.x1) - ORIGIN_X)
      minz = Math.max(0, Math.floor(q.z0) - ORIGIN_Z)
      maxz = Math.min(W - 1, Math.ceil(q.z1) - ORIGIN_Z)
    } else {
      if (kmaxx < 0) return empty()
      minx = Math.max(0, kminx - 2); minz = Math.max(0, kminz - 2)
      maxx = Math.min(W - 1, kmaxx + 2); maxz = Math.min(W - 1, kmaxz + 2)
    }
    if (minx > maxx || minz > maxz) return empty()
    const bw = maxx - minx + 1, bh = maxz - minz + 1
    let step = 1
    while (Math.ceil(bw / step) * Math.ceil(bh / step) > maxCells) step++
    const w = Math.ceil(bw / step), h = Math.ceil(bh / step)
    const out = new Uint8Array(w * h)
    const cout = new Uint8Array(w * h)
    for (let cz = 0; cz < h; cz++) {
      for (let cx = 0; cx < w; cx++) {
        let best = SENT, bestI = -1
        for (let dz = 0; dz < step; dz++) {
          const sz = minz + cz * step + dz
          if (sz > maxz) break
          const row = sz * W
          for (let dx = 0; dx < step; dx++) {
            const sx = minx + cx * step + dx
            if (sx > maxx) break
            const v = heights[row + sx]
            if (v !== SENT && v > best) { best = v; bestI = row + sx }
          }
        }
        const oi = cz * w + cx
        out[oi] = best === SENT ? 0 : Math.max(1, Math.min(255, Math.round((best - FLOOR) / SPAN * 254) + 1))
        cout[oi] = bestI >= 0 ? colors[bestI] : 0
      }
    }
    return { originX: ORIGIN_X + minx, originZ: ORIGIN_Z + minz, step, w, h, floor: FLOOR, span: SPAN, sea: SEA, known, data: Buffer.from(out).toString('base64'), cdata: Buffer.from(cout).toString('base64') }
  }

  return { init, setColumn, setHeight, load, save, saveSync, downsampled, knownCount }
}

module.exports = { createStore }
