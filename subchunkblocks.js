// Decodes a Bedrock network subchunk payload enough to read the block hash at any
// (x,y,z) within it. Only storage 0 (the main block layer) is needed for surface
// colors. Palette entries are the hashed runtime IDs (block_network_ids_are_hashes).
function decodeStorage0 (payload) {
  if (!payload || payload.length < 3) return null
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload.buffer || payload, payload.byteOffset || 0, payload.length)
  let off = 0
  const ver = payload[off++]
  let storages = 1
  if (ver === 8) storages = payload[off++]
  else if (ver === 9) { storages = payload[off++]; off++ /* y_index */ }
  else if (ver !== 1) return null
  if (storages < 1) return null
  const header = payload[off++]
  const bpb = header >> 1
  // palette/word reader
  function uvarint () { let r = 0, sh = 0, b; do { b = payload[off++]; r |= (b & 0x7f) << sh; sh += 7 } while (b & 0x80); return r >>> 0 }
  function zigzag () { const u = uvarint(); return (u >>> 1) ^ (-(u & 1)) }
  if (bpb === 0) { // uniform: 1 palette entry, no word data
    const pc = zigzag(); const pal = []; for (let i = 0; i < pc; i++) pal.push(zigzag() | 0)
    return { bpb: 0, pal, payload, wordsOff: 0, bpw: 1 }
  }
  const bpw = Math.floor(32 / bpb)
  const wc = Math.ceil(4096 / bpw)
  const wordsOff = off
  off += wc * 4
  const pc = zigzag()
  const pal = []
  for (let i = 0; i < pc; i++) pal.push(zigzag() | 0)
  return { bpb, bpw, wordsOff, payload, pal }
}

// Block-state hash at local (x,y,z) [0..15]. Bedrock order: (x<<8)|(z<<4)|y.
function hashAt (st, x, y, z) {
  if (!st) return 0
  if (st.bpb === 0) return st.pal[0] || 0
  const p = (x * 16 + z) * 16 + y
  const word = st.payload.readUInt32LE(st.wordsOff + Math.floor(p / st.bpw) * 4)
  const shift = (p % st.bpw) * st.bpb
  const idx = (word >>> shift) & ((1 << st.bpb) - 1)
  return st.pal[idx] || 0
}

module.exports = { decodeStorage0, hashAt }
