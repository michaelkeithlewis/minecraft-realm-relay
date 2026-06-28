// Maps Bedrock block-state HASHES (the network runtime IDs, since 1.26 uses
// block_network_ids_are_hashes) to a small color palette, by reversing the hash
// to a block name (FNV1a-32 of LE-NBT of {name:"minecraft:"+name, states}) and
// classifying the name. Built from minecraft-data's 1.21.111 bedrock blockStates
// (~15k states; close enough to 1.26 - new blocks fall back to a neutral color).
const nbt = require('prismarine-nbt')
const blocks = require('minecraft-data/minecraft-data/data/bedrock/1.21.111/blockStates.json')

// Palette: index -> [r,g,b]. 0 = unknown/other.
const PALETTE = [
  [120, 120, 124], // 0 unknown
  [54, 96, 198],   // 1 water
  [92, 148, 70],   // 2 grass / plains
  [58, 110, 48],   // 3 leaves / foliage
  [122, 90, 62],   // 4 dirt
  [216, 204, 150], // 5 sand
  [132, 132, 136], // 6 stone / cobble
  [160, 120, 74],  // 7 wood / planks / log
  [236, 240, 248], // 8 snow / ice
  [144, 136, 130], // 9 gravel
  [120, 52, 46],   // 10 netherrack / red-brown
  [232, 232, 232], // 11 white (wool/concrete/quartz)
  [38, 38, 44],    // 12 black / obsidian / coal
  [188, 62, 56],   // 13 red
  [206, 124, 50],  // 14 orange / copper / terracotta
  [212, 200, 72],  // 15 yellow / gold
  [62, 110, 188],  // 16 blue (lapis/blue wool)
  [80, 162, 86],   // 17 green block (emerald/green wool)
  [134, 76, 162],  // 18 purple / magenta
  [206, 220, 226], // 19 glass / diamond / light blue
  [96, 150, 64],   // 20 crops / farmland
  [150, 140, 110], // 21 path / mud / clay
  [222, 196, 140], // 22 wood-light (birch/sandstone)
  [92, 60, 40],    // 23 dark wood (spruce/dark oak)
  [200, 120, 150]  // 24 pink
]

function classify (name) {
  const n = name
  if (n === 'air' || n === 'cave_air' || n === 'void_air') return 0
  if (n.includes('water') || n === 'kelp' || n === 'seagrass') return 1
  if (n.includes('lava') || n === 'magma') return 14
  if (n.includes('leaves') || n === 'vine' || n.includes('azalea') || n === 'moss_block' || n === 'moss_carpet') return 3
  if (n.includes('grass') || n === 'fern' || n.includes('sapling') || n.includes('flower') && !n.includes('pot')) return 2
  if (n.includes('snow') || n.includes('ice') || n === 'powder_snow') return 8
  if (n.includes('sandstone')) return 22
  if (n.includes('red_sand')) return 14
  if (n.includes('sand')) return 5
  if (n.includes('gravel')) return 9
  if (n.includes('clay') || n.includes('mud') || n.includes('dirt_path') || n === 'rooted_dirt' || n === 'coarse_dirt' || n === 'podzol' || n === 'path') return 21
  if (n === 'dirt' || n === 'farmland' || n === 'grass_path') return 4
  if (n.includes('wheat') || n.includes('carrot') || n.includes('potato') || n.includes('beetroot') || n.includes('crop') || n.includes('melon') || n.includes('pumpkin') || n.includes('sugar_cane')) return 20
  if (n.includes('netherrack') || n.includes('nether_wart') || n.includes('crimson') || n.includes('nylium')) return 10
  if (n.includes('obsidian') || n.includes('coal') || n === 'bedrock' || n.includes('blackstone') || n.includes('basalt') || n === 'gravel_black') return 12
  if (n.includes('spruce') || n.includes('dark_oak') || n.includes('mangrove')) return 23
  if (n.includes('birch') || n.includes('bamboo')) return 22
  if (n.includes('log') || n.includes('planks') || n.includes('wood') || n.includes('_stem') || n.includes('fence') || n.includes('stripped')) return 7
  if (n.includes('lapis') || (n.includes('blue') && (n.includes('wool') || n.includes('concrete') || n.includes('terracotta') || n.includes('glazed')))) return 16
  if (n.includes('emerald') || (n.includes('green') && (n.includes('wool') || n.includes('concrete')))) return 17
  if (n.includes('purple') || n.includes('magenta') || n === 'amethyst_block') return 18
  if (n.includes('pink')) return 24
  if (n.includes('glass') || n.includes('diamond') || n === 'beacon' || n.includes('light_blue')) return 19
  if (n.includes('gold') || n.includes('yellow') || n === 'glowstone' || n === 'sea_lantern' || n.includes('honey')) return 15
  if (n.includes('copper') || n.includes('orange') || n.includes('terracotta') || n.includes('pumpkin')) return 14
  if (n.includes('redstone') || n.includes('red') || n === 'tnt' || n === 'brick' || n.includes('crimson')) return 13
  if (n.includes('quartz') || n.includes('white') || n === 'snow_block' || n.includes('calcite') || n.includes('diorite') || n === 'bone_block') return 11
  if (n.includes('stone') || n.includes('cobble') || n.includes('andesite') || n.includes('granite') || n.includes('deepslate') || n.includes('tuff') || n.includes('ore') || n.includes('brick') || n === 'gravel' || n.includes('furnace') || n.includes('iron') || n.includes('anvil')) return 6
  return 0
}

// Precompute hash -> palette index.
function ser (name, states) {
  const st = {}
  for (const k in states) {
    const s = states[k]
    if (s.type === 'int') st[k] = { type: 'int', value: s.value }
    else if (s.type === 'byte') st[k] = { type: 'byte', value: s.value }
    else st[k] = { type: 'string', value: String(s.value) }
  }
  const root = { type: 'compound', name: '', value: { name: { type: 'string', value: name }, states: { type: 'compound', value: st } } }
  return nbt.writeUncompressed(root, 'little')
}
function fnv1a (b) { let h = 0x811c9dc5 >>> 0; for (let i = 0; i < b.length; i++) { h = (h ^ b[i]) >>> 0; h = Math.imul(h, 0x01000193) >>> 0 } return h | 0 }

const hashToIndex = new Map()
for (const b of blocks) {
  const nm = b.name.startsWith('minecraft:') ? b.name.slice(10) : b.name
  const h = fnv1a(ser('minecraft:' + nm, b.states || {}))
  if (!hashToIndex.has(h)) hashToIndex.set(h, classify(nm))
}

function colorIndexForHash (h) { const v = hashToIndex.get(h | 0); return v === undefined ? 0 : v }

module.exports = { PALETTE, colorIndexForHash, hashToIndex, _classify: classify }
