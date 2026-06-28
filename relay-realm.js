// Realm death relay (NetherNet / NETHERNET_JSONRPC via BedrockX).
// Joins the Realm as the bot, watches chat for deaths, relays to Discord.

const path = require('path')
const fs = require('fs')
const { createClient } = require('bedrockx')
const { Authflow, Titles } = require('prismarine-auth')
const { RealmAPI } = require('prismarine-realms')
const { interpret } = require('./translate')
const { randomTaunt } = require('./taunts')
const { decodeStorage0, hashAt } = require('./subchunkblocks')
const { colorIndexForHash } = require('./blockcolors')

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, process.env.RELAY_CONFIG || 'config.json'), 'utf8'))
const REALM_ID = CONFIG.realmId || 21116358
const BOT_NAME = (CONFIG.botName || 'mikeyclaude').toLowerCase()
const VERSION = '1.26.30'
const AUTH_DIR = path.join(__dirname, CONFIG.authDir || 'auth-cache')
const ACCOUNT = CONFIG.account || 'your-bot-account@example.com'
const DIM = CONFIG.dim || 'overworld'              // which map this relay feeds (overworld | nether)
const DIM_ID = DIM === 'nether' ? 1 : 0            // bedrock dimension id this relay wants to live in
const DQ = DIM === 'overworld' ? '' : '?dim=' + DIM // ingest query tag for the map-server
let currentDim = DIM_ID                             // assume we're in this relay's target dimension (start_game's dimension field is unreliable); change_dimension corrects it on a real crossing
let netherEntered = false                           // (nether relay) true once we've crossed into the nether
let portalFound = null                               // (nether relay) {x,y,z,axis} of a detected portal to walk into
const log = (...a) => console.log(new Date().toISOString(), '[' + DIM + ']', ...a)
if (process.env.PKTLOG) global.__PKTLOG = true
if (process.env.BATCHLOG) global.__BATCHLOG = true

async function notify(text) {
  const n = CONFIG.notify || {}
  try {
    if (n.type === 'discord' && n.discordWebhook) {
      const r = await fetch(n.discordWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: text, username: 'Realm Watch' })
      })
      log('discord post ->', r.status, r.ok ? 'OK' : await r.text())
    } else if (n.type === 'telegram' && n.telegramBotToken) {
      await fetch(`https://api.telegram.org/bot${n.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: n.telegramChatId, text })
      })
    } else if (n.type === 'command') {
      // Pipe alerts to an arbitrary notifier command (set notify.command in config,
      // e.g. a script that forwards to Telegram/ntfy/etc). The text is passed as argv.
      const bin = n.command || process.env.NOTIFY_CMD
      if (bin) require('child_process').execFile(bin, ['[Realm] ' + text], () => {})
    } else {
      log('[notify - no sink configured] would send:', text)
    }
  } catch (err) {
    log('notify error:', err.message)
  }
}

// Alert when the bot maps REAL terrain far from spawn (a distant/idle-loaded world).
// Deduped per ~512-block region + a cooldown so a big find pings once, not hundreds.
let lastFarPing = 0
const farPinged = new Set()
function pingDiscovery (wx, wz, dist) {
  lastFarPing = Date.now()
  const url = CONFIG.mapUrl || 'http://localhost:3010'
  const text = 'Distant land found on the realm at X ' + wx + ', Z ' + wz +
    ' (about ' + Math.round(dist) + ' blocks from spawn). Open the map: ' + url
  log('FAR DISCOVERY', wx, wz, 'dist', Math.round(dist))
  postAlert(text) // -> realm-alerts channel (alongside login/death alerts, muteable)
}
function maybePingFar (ox, oz) {
  if (!CONFIG.farDiscoverDist) return
  const wx = ox * 16 + 8, wz = oz * 16 + 8
  const dist = Math.hypot(wx, wz)
  if (dist <= CONFIG.farDiscoverDist) return
  const key = Math.round(wx / 512) + ',' + Math.round(wz / 512)
  if (farPinged.has(key)) return
  farPinged.add(key)
  if (Date.now() - lastFarPing > 60000) { daily.discoveries.push('X ' + wx + ', Z ' + wz); pingDiscovery(wx, wz, dist) }
}

// ---- Running stats + daily briefing (replaces per-event login/death pings) ----
const STATS_FILE = path.join(__dirname, 'stats.json')
const BRIEF_FILE = path.join(__dirname, 'briefing.json')
function loadStats () {
  let s = {}
  try { s = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) } catch (_) {}
  return { deaths: s.deaths || {}, playtimeMs: s.playtimeMs || {}, firstSeen: s.firstSeen || {}, sessions: {} } // open sessions reset on restart
}
const STATS = loadStats()
let statsTimer = null
function saveStats () { if (statsTimer) return; statsTimer = setTimeout(() => { statsTimer = null; try { fs.writeFile(STATS_FILE, JSON.stringify(STATS), () => {}) } catch (_) {} }, 2000) }

let daily = freshDaily()
function freshDaily () { return { players: new Set(), deaths: 0, discoveries: [] } }

function briefState () { try { return JSON.parse(fs.readFileSync(BRIEF_FILE, 'utf8')) } catch (_) { return { enabled: true, hour: 9, lastPosted: null } } }
function saveBriefState (st) { try { fs.writeFileSync(BRIEF_FILE, JSON.stringify(st, null, 2)) } catch (_) {} }

function ctParts () {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
  const p = {}; for (const x of f.formatToParts(new Date())) p[x.type] = x.value
  return { date: p.year + '-' + p.month + '-' + p.day, hour: +p.hour }
}
function prettyName (lc) { for (const n of onlineRoster.values()) if (n.toLowerCase() === lc) return n; return lc }
function recordDeath (lc) { const n = prettyName(lc); STATS.deaths[n] = (STATS.deaths[n] || 0) + 1; daily.deaths++; saveStats() }
function recordLogin (name) { daily.players.add(name); if (!STATS.sessions[name]) { STATS.sessions[name] = Date.now(); if (!STATS.firstSeen[name]) STATS.firstSeen[name] = Date.now(); saveStats() } }
function recordLogout (name) { if (STATS.sessions[name]) { STATS.playtimeMs[name] = (STATS.playtimeMs[name] || 0) + (Date.now() - STATS.sessions[name]); delete STATS.sessions[name]; saveStats() } }

// Live login/death alerts -> their own (mutable) webhook, gated by a toggle file the
// /realm slash command flips. alerts.json: { enabled: bool, webhook: url }.
const ALERTS_FILE = path.join(__dirname, 'alerts.json')
function alertsCfg () { try { return JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')) } catch (_) { return {} } }
function postAlert (text) {
  const c = alertsCfg()
  if (c.enabled === false || !c.webhook) return // silenced, or alerts channel not set up yet
  try { fetch(c.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text, username: 'Realm Alerts' }) }).catch(() => {}) } catch (_) {}
}
// on-demand summary: the slash command drops briefing.trigger; post + clear it
const TRIGGER_FILE = path.join(__dirname, 'briefing.trigger')
setInterval(() => { if (fs.existsSync(TRIGGER_FILE)) { try { fs.unlinkSync(TRIGGER_FILE) } catch (_) {} postBriefing(ctParts().date) } }, 5000)

function fmtDur (ms) { const m = Math.floor(ms / 60000); const h = Math.floor(m / 60); return h > 0 ? h + 'h ' + (m % 60) + 'm' : m + 'm' }
function totalPlay () { const t = Object.assign({}, STATS.playtimeMs); const now = Date.now(); for (const n in STATS.sessions) t[n] = (t[n] || 0) + (now - STATS.sessions[n]); return t }
function board (obj, fmt) {
  const e = Object.entries(obj).filter(function (kv) { return kv[1] > 0 }).sort(function (a, b) { return b[1] - a[1] }).slice(0, 10)
  return e.length ? e.map(function (kv, i) { return (i + 1) + '. ' + kv[0] + ' - ' + (fmt ? fmt(kv[1]) : kv[1]) }).join('\n') : '(none yet)'
}
function postBriefing (date) {
  const online = [...onlineRoster.values()].filter(function (n) { return n.toLowerCase() !== BOT_NAME })
  const msg =
    'Daily Realm briefing - ' + date + '\n\n' +
    'Death count (all-time):\n' + board(STATS.deaths) + '\n\n' +
    'Time logged in (all-time):\n' + board(totalPlay(), fmtDur) + '\n\n' +
    'Today: ' + daily.players.size + ' on, ' + daily.deaths + ' death' + (daily.deaths === 1 ? '' : 's') + '.' +
    (daily.discoveries.length ? '\nDistant lands found: ' + daily.discoveries.join('; ') : '') +
    (online.length ? '\nOnline now: ' + online.join(', ') : '')
  log('posting daily briefing for', date)
  notify(msg)
}
// once per minute: post the briefing once per day at/after the configured CT hour
setInterval(function () {
  const st = briefState()
  if (!st.enabled) return
  const p = ctParts()
  if (p.hour >= (st.hour == null ? 9 : st.hour) && st.lastPosted !== p.date) {
    st.lastPosted = p.date; saveBriefState(st); postBriefing(p.date); daily = freshDaily()
  }
}, 60000)
process.on('exit', function () { // flush open sessions so playtime isn't lost on shutdown
  const now = Date.now()
  for (const n in STATS.sessions) STATS.playtimeMs[n] = (STATS.playtimeMs[n] || 0) + (now - STATS.sessions[n])
  try { fs.writeFileSync(STATS_FILE, JSON.stringify(STATS)) } catch (_) {}
})

// BedrockX's disconnect cleanup can throw async (null signalling), and Mojang
// rejects reconnects that race the previous session (server_id_conflict).
// Simplest robust approach: on any disconnect, exit and let systemd restart
// fresh after a delay long enough for the old session to clear.
let activeClient = null // set in start(); used for graceful disconnect so the realm releases our session fast
function bail(why) {
  log('exiting for clean restart:', why)
  process.exit(1)
}
// Backstop: some incoming packets the realm sends are corrupt/truncated and the
// bedrockx parser throws on them. Those are transient and per-packet, so they
// must NOT crash-restart the whole bot (that was the "leaving and coming back"
// loop). Recognise the known parse/reassembly errors and swallow them; only
// genuinely fatal errors fall through to bail() + restart.
const RECOVERABLE = /unexpected end of file|invalid promised segments|bad packet header|unexpected eof|deserialize|read.*out of bounds|cannot read properties of undefined.*read|premature end/i
function fatalOrSkip(tag, e) {
  const msg = e?.message || String(e)
  if (RECOVERABLE.test(msg)) { log('skipped non-fatal packet error (' + tag + '):', msg); return }
  bail(tag + ': ' + msg)
}
process.on('uncaughtException', (e) => fatalOrSkip('uncaughtException', e))
process.on('unhandledRejection', (e) => fatalOrSkip('unhandledRejection', e))
process.on('SIGTERM', () => { try { if (activeClient) activeClient.disconnect('relay shutdown') } catch (_) {} setTimeout(() => process.exit(0), 700) }) // graceful disconnect -> no ghost session/conflict

// ---- feed the standalone map-server (map-server.js) over a private localhost
// ingest port. The map server owns the terrain store + HTTP serving, so the
// public link stays up even while this bot process reconnects.
const INGEST = 'http://127.0.0.1:' + (CONFIG.ingestPort || 3011)
const tracked = new Map()  // runtime_id -> { name, x, y, z, t }
const uidToRid = new Map() // unique_id -> runtime_id
const uidName = new Map()   // entity_unique_id -> name, for the player_location (locator bar) packet
let plocCount = 0           // count of player_location packets seen (diagnostic)
const onlineRoster = new Map() // uuid -> name (everyone on the realm, from player_list)
const lastSeen = new Map() // lowercase name -> { x, y, z, t } freshest known position (for follow)
let followName = null       // a player the bot has been told to follow (from the map server)
let liveGoto = null         // {x,z} the user clicked to send the bot to (live, from the map server)
let worldTime = null        // Minecraft world time in ticks (from set_time), for the map clock
let worldTimeAt = 0         // Date.now() when worldTime was last received (to extrapolate)
// Roam: gravitate the bot's mapping toward the most recent markers (where players have been),
// doing small random circles around them rather than hovering.
let markerCenter = null     // {x,z} of the newest marker
let recentMarkers = []      // last few markers, to wander between
let roamC = null            // current small-circle center
let roamUntil = 0           // when to pick a new random circle center
let roamAng = 0             // current circle angle
function refreshMarkers () {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'markers.json'), 'utf8'))
    if (Array.isArray(m) && m.length) { recentMarkers = m.slice(-8); markerCenter = { x: m[m.length - 1].x, z: m[m.length - 1].z } }
  } catch (_) {}
}
refreshMarkers(); setInterval(refreshMarkers, 15000)
// Mapping run: spiral out to far extremes to catch terrain the marker-roam missed.
let mapRun = false
function refreshMapRun () { try { mapRun = !!JSON.parse(fs.readFileSync(path.join(__dirname, 'maprun.json'), 'utf8')).on } catch (_) { mapRun = false } }
refreshMapRun(); setInterval(refreshMapRun, 5000)
let mrTheta = 1
const STALE_MS = 300000
let botPos = null          // the bot's own position

function noteSeen (name, x, y, z) {
  if (!name || typeof x !== 'number') return
  lastSeen.set(name.toLowerCase(), { name, x, y, z, t: Date.now() })
}

// ---- night-quit: when real players are online during a sleepable night, the bot
// disconnects so it doesn't block the "all overworld players asleep" night-skip.
// (A bot can't use a bed - and beds explode in the Nether - so leaving is the only
// way for it to "sleep".) It holds off reconnecting for nightHoldSec, then rejoins
// and re-checks; if the players skipped the night it'll already be morning.
const NIGHT_HOLD_FILE = path.join(__dirname, 'night-hold.json')
const SLEEP_START = CONFIG.nightSleepStart || 12542 // earliest tick of day a player can enter a bed
const SLEEP_END = CONFIG.nightSleepEnd || 23458     // latest tick before morning blocks sleeping
const OTHER_BOTS = (CONFIG.botNames || []).map((s) => String(s).toLowerCase())
function realPlayerCount () {
  let n = 0
  for (const name of onlineRoster.values()) {
    const ln = name.toLowerCase()
    if (ln === BOT_NAME || OTHER_BOTS.includes(ln)) continue
    n++
  }
  return n
}
function currentTod () {
  if (worldTime == null) return null
  const t = worldTime + ((Date.now() - worldTimeAt) / 1000) * 20 // gametime advances ~20 ticks/sec real time
  return ((t % 24000) + 24000) % 24000
}
function isSleepTime () { const tod = currentTod(); return tod != null && tod >= SLEEP_START && tod <= SLEEP_END }
function nightQuitNow (tod, reason) {
  const holdSec = CONFIG.nightHoldSec || 90
  try { fs.writeFileSync(NIGHT_HOLD_FILE, JSON.stringify({ until: Date.now() + holdSec * 1000, tod: Math.round(tod), at: Date.now() })) } catch (_) {}
  log('NIGHT-QUIT (' + reason + '): tod=' + Math.round(tod) + ', ' + realPlayerCount() + ' real player(s) online -> disconnecting so the night can pass; holding ' + holdSec + 's')
  process.exit(0)
}
// Automatic, purely time-based step-out. OFF by default: with a 50%-must-sleep rule
// the bot (one body) rarely changes the outcome, so we don't kill the live map every
// night. The on-demand sleep command in the text handler is the real trigger.
function maybeNightQuit () {
  if (!CONFIG.nightAutoQuit) return
  if (!isSleepTime() || realPlayerCount() < 1) return
  nightQuitNow(currentTod(), 'auto')
}

function postState() {
  const now = Date.now()
  // Build dots from lastSeen, which now holds EVERY player's live position via the
  // locator-bar (player_location) packet, not just the handful the bot has in view.
  const players = []
  for (const [ln, p] of lastSeen) {
    if (now - p.t > STALE_MS) { lastSeen.delete(ln); continue }
    if (typeof p.x !== 'number' || ln === BOT_NAME) continue
    players.push({ name: p.name || ln, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), t: p.t })
  }
  const bot = (botPos && typeof botPos.x === 'number') ? { x: Math.round(botPos.x), y: Math.round(botPos.y), z: Math.round(botPos.z) } : null
  const online = [...onlineRoster.values()].filter((n) => n.toLowerCase() !== BOT_NAME)
  const located = [...lastSeen.keys()] // who the bot can actually follow (has a position for)
  if (DIM === 'nether' && currentDim !== DIM_ID) return // don't feed the nether map while still transiting the overworld
  fetch(INGEST + '/ingest/state' + DQ, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ players, bot, online, located, follow: followName, time: worldTime, timeAt: worldTimeAt })
  }).then((r) => r.ok ? r.json() : null).then((j) => { if (j) { if ('follow' in j) followName = j.follow || null; if ('goto' in j) liveGoto = j.goto || null } }).catch(() => {})
}

// Pending decoded terrain chunks, flushed to the map server in binary batches.
const tQueue = [] // { cx, cz, arr: Int16Array(256) }  (-32768 = no data for that column)
function flushTerrain() {
  if (!tQueue.length) return
  const batch = tQueue.splice(0, tQueue.length)
  const buf = Buffer.allocUnsafe(batch.length * 776) // 8 hdr + 512 heights + 256 colors
  let o = 0
  for (const c of batch) {
    buf.writeInt32LE(c.cx, o); buf.writeInt32LE(c.cz, o + 4)
    for (let i = 0; i < 256; i++) buf.writeInt16LE(c.arr[i], o + 8 + i * 2)
    const cb = o + 520
    for (let i = 0; i < 256; i++) buf[cb + i] = c.col ? c.col[i] : 0
    o += 776
  }
  if (DIM === 'nether' && currentDim !== DIM_ID) return // only map terrain once we're actually in the nether
  fetch(INGEST + '/ingest/terrain' + DQ, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: buf }).catch(() => {})
}

async function start() {
  const authflow = new Authflow(ACCOUNT, AUTH_DIR,
    { authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', flow: 'live' },
    (res) => log('MSA SIGN-IN NEEDED:', res.message))

  let join
  try {
    const api = RealmAPI.from(authflow, 'bedrock', { minecraftVersion: VERSION })
    join = await api.rest.get(`/worlds/${REALM_ID}/join`)
  } catch (e) {
    return bail('realm join lookup failed: ' + e.message)
  }
  log('connecting via', join.networkProtocol, 'to', join.address)

  const client = activeClient = createClient({
    profilesFolder: AUTH_DIR,
    authTitle: Titles.MinecraftNintendoSwitch,
    deviceType: 'Nintendo',
    flow: 'live',
    version: VERSION,
    protocolVersion: 1001,
    authflow,
    transport: join.networkProtocol,
    networkId: join.address,
    skinData: {}
  })

  const players = new Map() // uuid -> username, for join/leave detection
  let announceJoins = false
  let spawnedOnce = false
  let botEntityId = null     // bot's entity unique id (for command origin)
  let botRuntimeId = null    // bot's runtime entity id
  let botUuid = null         // bot's own player UUID (for the command_request origin)
  let probedCommand = false  // one-shot command-channel test

  // Send a server command as this player. Requires the bot to be opped on the
  // realm for most commands; an unopped command still parses and replies with a
  // permission error, which proves the command channel works.
  function sendCommand(cmd) {
    try {
      client.write('command_request', {
        command: cmd,
        origin: {
          type: 'player',
          uuid: botUuid || require('crypto').randomUUID(), // real player UUID, not all-zeros (server rejects nil)
          request_id: ''
        },
        internal: false,
        version: 66 // current Bedrock command version (36 was stale)
      })
      log('-> command sent:', cmd)
    } catch (e) {
      log('command send error:', e.message)
    }
  }

  // ---- (nether relay only) get the bot into the Nether. The bot spawns in the
  // overworld, so we op it (done out-of-band) and run an /execute teleport into
  // the nether at a safe altitude; the heartbeat flies from wherever it lands.
  // Re-tries until change_dimension confirms we crossed, then stops.
  let netherTries = 0
  function seekNether () {
    if (DIM !== 'nether' || currentDim === DIM_ID) return // already there
    if (CONFIG.netherEntry === 'off') return // entry disabled (debug)
    const maxTries = CONFIG.netherMaxTries != null ? CONFIG.netherMaxTries : 12
    if (netherTries >= maxTries) { log('NETHER ENTRY FAILED after', netherTries, 'tries - command tp likely blocked (op/cheats). Needs portal fallback.'); return }
    netherTries++
    const tp = CONFIG.netherTp || [0, 110, 0]
    sendCommand('execute in nether run tp @s ' + tp[0] + ' ' + tp[1] + ' ' + tp[2])
    log('nether-entry attempt', netherTries, '-> tp into nether at', tp.join(','))
    setTimeout(seekNether, CONFIG.netherTryMs || 6000)
  }

  // ---- movement heartbeat + patrol ----
  // Once "initialized" the server expects a player_auth_input every tick; without
  // it the bot is timed out after ~15s. This heartbeat keeps the bot alive AND
  // flies it on a high-altitude patrol so the live map can see the whole world.
  // (Server commands like /tp/gamemode don't survive this transport, so the bot
  // physically flies instead. The realm accepts the flight with no anti-cheat.)
  let hbTimer = null
  let selfPos = null
  let hbTick = 0n
  const HB_MS = 50                              // 20 Hz
  const PATROL_Y = CONFIG.patrolY || 120        // cruise altitude (above terrain/mobs)
  let SPEED = CONFIG.patrolSpeed || 1.0         // blocks per tick (mode-dependent)
  let DWELL_MS = CONFIG.dwellMs || 5000
  let WAYPOINTS = []
  let wpIndex = 0
  let dwellUntil = 0
  let mode = null

  function buildWaypoints(cx, cz, R, S) {
    const offs = []
    for (let o = -R; o <= R + 1e-6; o += S) offs.push(Math.round(o))
    const wps = []
    // serpentine rows so consecutive waypoints are adjacent (short hops)
    offs.forEach((zz, i) => {
      const row = (i % 2 === 0) ? offs : offs.slice().reverse()
      for (const xx of row) wps.push({ x: cx + xx, y: PATROL_Y, z: cz + zz })
    })
    return wps
  }

  // Concentric rings from rMin..rMax around (cx,cz): covers every direction at a
  // given radius, so a base ~N blocks out in ANY direction gets crossed.
  function buildRings (cx, cz, rMin, rMax, rStep, pt) {
    // Scan radii center-out (the ~10k the user expects first), then expand.
    const center = CONFIG.ringFocus != null ? CONFIG.ringFocus : (rMin + rMax) / 2
    const radii = []
    for (let r = rMin; r <= rMax + 1; r += rStep) radii.push(r)
    radii.sort((a, b) => Math.abs(a - center) - Math.abs(b - center))
    const wps = []
    for (const r of radii) {
      const n = Math.max(12, Math.round(2 * Math.PI * r / pt))
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * 2 * Math.PI
        wps.push({ x: Math.round(cx + r * Math.cos(a)), y: PATROL_Y, z: Math.round(cz + r * Math.sin(a)) })
      }
    }
    return wps
  }

  // True only when a NON-ignored real player is online. The owner (Mklewis91)
  // is usually AFK, so his presence alone shouldn't pull the bot off the wide
  // terrain sweep into play-area watch mode.
  // A real (non-ignored) player actually IN VIEW right now. Watch mode is only
  // worthwhile when someone's actually nearby; otherwise the bot should search
  // wide (which both maps terrain AND discovers where far players are).
  function playerInView() {
    const ignore = (CONFIG.ignoreNames || []).map((n) => n.toLowerCase())
    const now = Date.now()
    for (const e of tracked.values()) {
      if (now - e.t > 30000) continue
      const ln = (e.name || '').toLowerCase()
      if (ln === BOT_NAME || ignore.includes(ln)) continue
      return true
    }
    return false
  }

  // Freshest known position of the player we've been told to follow (or null).
  function isTracked (name) {
    const ln = name.toLowerCase()
    for (const e of tracked.values()) if ((e.name || '').toLowerCase() === ln) return true
    return false
  }
  function followPos() {
    if (!followName) return null
    const p = lastSeen.get(followName.toLowerCase())
    if (!p) return null
    // Keep following a player who is standing still (no move packets) as long as they're
    // still in view; only count them lost when the position is stale AND they left view.
    if (Date.now() - p.t > (CONFIG.followStaleMs || 120000) && !isTracked(followName)) return null
    return p
  }
  function isOnline (name) {
    const ln = name.toLowerCase()
    for (const n of onlineRoster.values()) if (n.toLowerCase() === ln) return true
    return false
  }

  // FOLLOW a chosen player (real-time map their area) > WATCH the play area when
  // friends are online (the bot only sees players within ~400 blocks, so it must
  // hover where they are) > SEARCH wide for terrain.
  function setMode(m) {
    if (m === mode) return
    mode = m
    if (m === 'follow') { SPEED = CONFIG.followSpeed || 5.0; log('patrol mode -> follow', followName); return }
    let cx, cz, R, S
    if (m === 'watch') {
      cx = CONFIG.playCenterX != null ? CONFIG.playCenterX : 350
      cz = CONFIG.playCenterZ != null ? CONFIG.playCenterZ : -60
      R = CONFIG.playRange || 1200; S = CONFIG.playStep || 220
      SPEED = CONFIG.playSpeed || 2.5; DWELL_MS = CONFIG.playDwell || 1500
    } else if (m === 'seek') {
      const ls = followName ? lastSeen.get(followName.toLowerCase()) : null
      const recent = ls && (Date.now() - ls.t < 180000)
      if (recent) {
        // lost someone we just had -> tight re-acquire right where they were (no drift)
        cx = Math.round(ls.x); cz = Math.round(ls.z)
        R = CONFIG.seekRange || 600; S = CONFIG.seekStep || 200
      } else {
        // never located them yet -> come NEAR SPAWN (players congregate there) and sweep to find them
        cx = CONFIG.seekCenterX != null ? CONFIG.seekCenterX : 0
        cz = CONFIG.seekCenterZ != null ? CONFIG.seekCenterZ : 0
        R = CONFIG.seekFindRange || 1000; S = CONFIG.seekStep || 220
      }
      SPEED = CONFIG.seekSpeed || 6.0; DWELL_MS = CONFIG.seekDwell || 250
    } else if (CONFIG.focusX != null) {
      // focused sweep around a known point (e.g. a portal exit) instead of the wide rings
      cx = CONFIG.focusX; cz = CONFIG.focusZ || 0
      R = CONFIG.focusRange || 700; S = CONFIG.focusStep || 250
      SPEED = CONFIG.focusSpeed || 5.0; DWELL_MS = CONFIG.focusDwell || 300
    } else {
      cx = CONFIG.patrolCenterX || 0; cz = CONFIG.patrolCenterZ || 0
      R = CONFIG.patrolRange || 5000; S = CONFIG.patrolStep || 300
      SPEED = CONFIG.patrolSpeed || 5.0; DWELL_MS = CONFIG.dwellMs || 400
    }
    WAYPOINTS = (CONFIG.scanRings && m === 'search' && CONFIG.focusX == null)
      ? buildRings(cx, cz, CONFIG.ringMin || 8000, CONFIG.ringMax || 12000, CONFIG.ringStep || 700, S)
      : buildWaypoints(cx, cz, R, S)
    wpIndex = 0; dwellUntil = 0
    log('patrol mode ->', m, '|', WAYPOINTS.length, 'wp,', Math.round(SPEED * 20), 'b/s, center', cx + ',' + cz)
  }

  function sendAuthInput(delta, inputData) {
    if (!selfPos) return
    try {
      client.write('player_auth_input', {
        pitch: 0, yaw: 0,
        position: { x: selfPos.x, y: selfPos.y, z: selfPos.z },
        move_vector: { x: 0, z: 0 },
        head_yaw: 0,
        input_data: inputData || {},
        input_mode: 'mouse',
        play_mode: 'normal',
        interaction_model: 'crosshair',
        interact_rotation: { x: 0, z: 0 },
        tick: hbTick++,
        delta: delta || { x: 0, y: 0, z: 0 },
        analogue_move_vector: { x: 0, z: 0 },
        camera_orientation: { x: 0, y: 0, z: 0 },
        raw_move_vector: { x: 0, z: 0 }
      })
    } catch (_) { /* channel closing; bail handlers will catch the close */ }
  }

  function startHeartbeat() {
    if (hbTimer || !botPos) return
    selfPos = { x: botPos.x, y: botPos.y, z: botPos.z }
    // Search wide by default (maps terrain + discovers players, marking them
    // followable as it passes). Only lock onto someone when explicitly followed.
    function pickMode() {
      if (followName && followPos()) return 'follow'        // can see them -> trail them (top priority)
      if (CONFIG.focusX != null) return 'search'             // sent to a specific point -> fly there
      if (followName && isOnline(followName)) return 'seek'  // online but unlocated -> sweep spawn to find them
      return 'search'
    }
    setMode(pickMode())
    setInterval(() => setMode(pickMode()), 3000)
    if (CONFIG.nightAutoQuit) { setTimeout(maybeNightQuit, 1500); setInterval(maybeNightQuit, 8000) } // optional auto step-out at night (off by default)
    log('heartbeat + patrol starting at', JSON.stringify(selfPos))
    hbTimer = setInterval(() => {
      if (!selfPos) return
      // Nether bot: once the scanner has locked a portal, walk precisely into its centre
      // and stand there (~4s) to trigger the crossing.
      if (DIM === 'nether' && currentDim !== DIM_ID && portalFound && !CONFIG.noAutoEntry) {
        const tx = portalFound.x + 0.5, ty = portalFound.y, tz = portalFound.z + 0.5
        const dx = tx - selfPos.x, dy = ty - selfPos.y, dz = tz - selfPos.z
        const dist = Math.hypot(dx, dy, dz)
        let d2 = { x: 0, y: 0, z: 0 }
        const sp = 0.45
        if (dist > sp) { const k = sp / dist; d2 = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += d2.x; selfPos.y += d2.y; selfPos.z += d2.z }
        else { selfPos.x = tx; selfPos.y = ty; selfPos.z = tz }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
        sendAuthInput(d2, null)
        return
      }
      // Nether bot pre-entry standby: hold still at spawn (stable, won't die) until it's
      // moved into the nether. Once currentDim flips to the nether the bot falls through to
      // the normal patrol/roam below and maps. A gotoTarget/portalCross in config overrides
      // this to fly the bot to a portal for an auto-cross attempt.
      if (DIM === 'nether' && currentDim !== DIM_ID && !CONFIG.portalCross && !CONFIG.gotoTarget) { botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }; sendAuthInput({ x: 0, y: 0, z: 0 }, null); return }
      let delta = { x: 0, y: 0, z: 0 }
      let hbInput = null
      const pc = CONFIG.portalCross // {x,y,z,axis,amp} - oscillate through a portal plane to trigger it
      const gt = CONFIG.gotoTarget // {x,y,z} - fly straight to a point (e.g. into a portal), no climb
      const fp = (mode === 'follow') ? followPos() : null
      if (pc) {
        if (!global.__pcDir) global.__pcDir = 1
        const ax = pc.axis === 'z' ? 'z' : 'x'
        const tgt = { x: pc.x, y: pc.y, z: pc.z }
        tgt[ax] += global.__pcDir * (pc.amp || 3)
        const sp = 0.5
        const dx = tgt.x - selfPos.x, dy = tgt.y - selfPos.y, dz = tgt.z - selfPos.z
        const dist = Math.hypot(dx, dy, dz)
        if (dist > sp) { const k = sp / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
        else { global.__pcDir *= -1 } // reached one side -> reverse, crossing the portal each pass
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (gt) {
        const sp = CONFIG.gotoSpeed || 0.5
        const horiz = Math.hypot(gt.x - selfPos.x, gt.z - selfPos.z)
        if (horiz <= 1) {
          // At the portal column: simulate gravity - fall and land on the floor,
          // then hop up and fall again, so the server sees a REAL grounded landing.
          selfPos.x = gt.x; selfPos.z = gt.z
          if (global.__pv == null) global.__pv = 0
          global.__pv += 0.08
          selfPos.y -= global.__pv
          delta = { x: 0, y: -global.__pv, z: 0 }
          if (selfPos.y <= gt.y) {
            selfPos.y = gt.y; global.__pv = 0; hbInput = { vertical_collision: true }
            global.__landT = (global.__landT || 0) + 1
            if (global.__landT > 18) { selfPos.y = gt.y + 1.8; global.__landT = 0 } // hop to fall again
          }
        } else {
          const aimY = horiz > 12 ? PATROL_Y : (gt.y + 1)
          const dx = gt.x - selfPos.x, dy = aimY - selfPos.y, dz = gt.z - selfPos.z
          const dist = Math.hypot(dx, dy, dz)
          if (dist > sp) { const k = sp / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
          else { selfPos.x = gt.x; selfPos.z = gt.z; selfPos.y = gt.y + 1 }
        }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (fp) {
        // Trail the followed player but ORBIT a radius around them (moving with them),
        // so it maps a wider region around their route, not just directly overhead.
        const fr = CONFIG.followCircle || 180
        const ang = Number(hbTick) * (SPEED / Math.max(fr, 20))
        const ox = fp.x + fr * Math.cos(ang), oz = fp.z + fr * Math.sin(ang)
        const atAlt = selfPos.y >= PATROL_Y - 3
        const aim = atAlt ? { x: ox, y: PATROL_Y, z: oz } : { x: selfPos.x, y: PATROL_Y, z: selfPos.z }
        const dx = aim.x - selfPos.x, dy = aim.y - selfPos.y, dz = aim.z - selfPos.z
        const dist = Math.hypot(dx, dy, dz)
        if (dist > SPEED) { const k = SPEED / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
        else { selfPos = { x: aim.x, y: aim.y, z: aim.z } }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (liveGoto) {
        // fly to a sent point; once overhead, descend to the requested Y to match the player's altitude
        const cx = liveGoto.x, cz = liveGoto.z, ty = (liveGoto.y != null) ? liveGoto.y : PATROL_Y
        const R = CONFIG.gotoRadius || 400, sp = CONFIG.gotoFlySpeed || 7
        const horiz = Math.hypot(cx - selfPos.x, cz - selfPos.z)
        let aim
        if (horiz > R + 80) { const atAlt = selfPos.y >= PATROL_Y - 3; aim = atAlt ? { x: cx, y: PATROL_Y, z: cz } : { x: selfPos.x, y: PATROL_Y, z: selfPos.z } } // travel in
        else { const ang = Number(hbTick) * (sp / R); aim = { x: cx + R * Math.cos(ang), y: ty, z: cz + R * Math.sin(ang) } } // orbit to map the area
        const dx = aim.x - selfPos.x, dy = aim.y - selfPos.y, dz = aim.z - selfPos.z, dist = Math.hypot(dx, dy, dz)
        if (dist > sp) { const k = sp / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
        else { selfPos = { x: aim.x, y: aim.y, z: aim.z } }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (mapRun) {
        // wide mapping run: fly an outward spiral to ~25k covering all directions, then restart
        const maxR = CONFIG.mapRunRange || 25000, spacing = CONFIG.mapRunSpacing || 700, sp = CONFIG.mapRunSpeed || 8
        let rr = spacing * mrTheta / (2 * Math.PI)
        if (rr > maxR) { mrTheta = 1; rr = spacing * mrTheta / (2 * Math.PI) }
        const tx = rr * Math.cos(mrTheta), tz = rr * Math.sin(mrTheta)
        const atAlt = selfPos.y >= PATROL_Y - 3
        const aim = atAlt ? { x: tx, y: PATROL_Y, z: tz } : { x: selfPos.x, y: PATROL_Y, z: selfPos.z }
        const dx = aim.x - selfPos.x, dy = aim.y - selfPos.y, dz = aim.z - selfPos.z, dist = Math.hypot(dx, dy, dz)
        if (dist > sp) { const k = sp / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
        else { selfPos = { x: aim.x, y: aim.y, z: aim.z } }
        if (atAlt && dist <= sp * 3) mrTheta += sp / Math.max(rr, 50) // advance the spiral once we're on it
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (CONFIG.roamMarkers && (markerCenter || recentMarkers.length)) {
        // map where we've been: fly to a random recent marker (or near the newest) and do a small circle there
        const now = Date.now()
        const sp = CONFIG.roamSpeed || 6, rr = CONFIG.roamCircle || 190, spread = CONFIG.roamSpread || 650
        const rnd = (r) => Math.round((Math.random() * 2 - 1) * r)
        if (!roamC || now > roamUntil) {
          if (recentMarkers.length && Math.random() < 0.6) { const k = recentMarkers[Math.floor(Math.random() * recentMarkers.length)]; roamC = { x: k.x + rnd(220), z: k.z + rnd(220) } }
          else { const c = markerCenter || recentMarkers[recentMarkers.length - 1]; roamC = { x: c.x + rnd(spread), z: c.z + rnd(spread) } }
          roamUntil = now + (CONFIG.roamDwellMs || 20000); roamAng = Math.random() * 6.283
        }
        const horiz = Math.hypot(roamC.x - selfPos.x, roamC.z - selfPos.z)
        let aim
        if (horiz > rr + 70) { const atAlt = selfPos.y >= PATROL_Y - 3; aim = atAlt ? { x: roamC.x, y: PATROL_Y, z: roamC.z } : { x: selfPos.x, y: PATROL_Y, z: selfPos.z } }
        else { roamAng += sp / rr; aim = { x: roamC.x + rr * Math.cos(roamAng), y: PATROL_Y, z: roamC.z + rr * Math.sin(roamAng) } }
        const dx = aim.x - selfPos.x, dy = aim.y - selfPos.y, dz = aim.z - selfPos.z, dist = Math.hypot(dx, dy, dz)
        if (dist > sp) { const k = sp / dist; delta = { x: dx * k, y: dy * k, z: dz * k }; selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z }
        else { selfPos = { x: aim.x, y: aim.y, z: aim.z } }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      } else if (CONFIG.patrol && WAYPOINTS.length) {
        const wp = WAYPOINTS[wpIndex]
        // Climb straight up to cruise altitude before travelling horizontally,
        // so the bot never skims terrain/mobs at low Y (where it dies).
        const atAltitude = selfPos.y >= PATROL_Y - 3
        const aim = atAltitude ? wp : { x: selfPos.x, y: PATROL_Y, z: selfPos.z }
        const dx = aim.x - selfPos.x, dy = aim.y - selfPos.y, dz = aim.z - selfPos.z
        const dist = Math.hypot(dx, dy, dz)
        if (dist > SPEED) {
          const k = SPEED / dist
          delta = { x: dx * k, y: dy * k, z: dz * k }
          selfPos.x += delta.x; selfPos.y += delta.y; selfPos.z += delta.z
        } else if (atAltitude) {
          // arrived at the waypoint: dwell to let chunks/players load, then advance
          selfPos = { x: wp.x, y: wp.y, z: wp.z }
          const now = Date.now()
          if (!dwellUntil) dwellUntil = now + DWELL_MS
          else if (now >= dwellUntil) {
            dwellUntil = 0
            wpIndex = (wpIndex + 1) % WAYPOINTS.length
            if (wpIndex === 0) log('patrol loop complete, restarting sweep')
          }
        } else {
          selfPos.y = PATROL_Y // reached cruise altitude; head to waypoint next tick
        }
        botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      }
      sendAuthInput(delta, hbInput)
    }, HB_MS)
    if (CONFIG.terrain) setInterval(sampleTerrainAroundBot, CONFIG.terrainSampleMs || 500)
  }

  client.on('packet_violation_warning', (p) => log('PACKET VIOLATION:', JSON.stringify(p)))
  client.on('update_abilities', (p) => { try { log('ABILITIES:', JSON.stringify(p).slice(0, 500)) } catch (_) {} })
  client.on('set_player_game_type', (p) => log('SET_GAME_TYPE:', JSON.stringify(p)))
  client.on('command_output', (p) => {
    try {
      const lines = (p.output || []).map(o => o.message_id + (o.parameters && o.parameters.length ? ' ' + o.parameters.join(' ') : ''))
      log('COMMAND_OUTPUT success_count=' + p.success_count + ' type=' + p.output_type + ' ::', JSON.stringify(lines))
    } catch (_) { log('command_output (unparsed):', JSON.stringify(p).slice(0, 300)) }
  })

  client.on('play_status', (d) => {
    if (d.status === 'login_success') {
      log('logged in to realm')
      // Absorb the initial roster silently, then announce real joins/leaves.
      setTimeout(() => { announceJoins = true }, 6000)
    }
    if (d.status === 'player_spawn') {
      spawnedOnce = true
      try {
        client.write('serverbound_loading_screen', { type: 1 })
        client.write('serverbound_loading_screen', { type: 2 })
        // Announce the player as fully initialized. BedrockX's client never
        // sends this; without it the server treats us as not-ready and drops
        // the connection the moment we send any gameplay packet (command/move).
        if (botRuntimeId != null) client.write('set_local_player_as_initialized', { runtime_entity_id: botRuntimeId })
      } catch (e) { log('init write error:', e.message) }
      log('spawned + initialized, watching for deaths')
      if (CONFIG.enableHeartbeat) setTimeout(startHeartbeat, 500)
      if (DIM === 'nether' && currentDim !== DIM_ID) setTimeout(seekNether, 3000) // jump to the nether after spawn settles
      // One-shot probe: confirm the command channel works (reply expected even
      // while unopped). Delay so the world is fully ready.
    }
  })

  // Ghost mode: when the bot dies, do NOT respawn. It stays on the death screen,
  // invisible and unkillable, but still fully connected and receiving all chat
  // and player-list updates. This stops the constant deaths without needing to
  // physically move or dig.
  let ghosted = false
  client.on('respawn', (p) => {
    if (!spawnedOnce) {
      // Initial spawn handshake: must complete it so the bot fully spawns.
      try { client.write('respawn', { position: p.position, state: 2, runtime_entity_id: p.runtime_entity_id }) } catch (_) {}
    } else if (CONFIG.patrol) {
      // Patrol keeps the bot airborne; if it dies (rare at altitude), respawn
      // and let the heartbeat fly it back up to its waypoint.
      try { client.write('respawn', { position: p.position, state: 2, runtime_entity_id: p.runtime_entity_id }) } catch (_) {}
      if (selfPos && p.position) selfPos = { x: p.position.x, y: p.position.y, z: p.position.z }
      log('bot died -> respawned, climbing back to patrol')
    } else if (!ghosted) {
      // A death after we're alive: stay dead (ghost), hidden and unkillable.
      ghosted = true
      log('bot died -> ghost mode (staying dead, hidden, still watching)')
    }
  })

  client.on('text', (p) => {
    // On-demand "go to bed": a player types the sleep keyword in chat when they want
    // to skip the night, and the bot steps out so it isn't padding the 50%-must-sleep
    // count. Only acts during the sleepable night window, so it never quits for nothing.
    if (DIM === 'overworld' && p && p.type === 'chat' && typeof p.message === 'string') {
      const src = String(p.source_name || '').toLowerCase()
      const msg = p.message.trim().toLowerCase()
      const cmd = (CONFIG.sleepCmd || '!sleep').toLowerCase()
      if (msg === cmd && src !== BOT_NAME && !OTHER_BOTS.includes(src)) {
        if (isSleepTime()) { log('SLEEP CMD from ' + (p.source_name || '?')); nightQuitNow(currentTod(), 'chat:' + (p.source_name || '?')) }
        else log('sleep cmd from ' + (p.source_name || '?') + ' ignored (tod=' + Math.round(currentTod() || -1) + ', not night)')
      }
    }
    const { kind, text } = interpret(p)
    if (!text) return
    if (kind === 'death') {
      const victim = String((p.parameters && p.parameters[0]) || '').toLowerCase()
      if (victim === BOT_NAME) return // ignore the bot's own deaths
      log('DEATH:', text)
      recordDeath(victim) // tallied into the daily briefing
      const dpos = lastSeen.get(victim) // locator-bar position, freshest known spot
      if (dpos) {
        const body = JSON.stringify({ x: Math.round(dpos.x), z: Math.round(dpos.z), y: Math.round(dpos.y), note: prettyName(victim) + ' died here', by: prettyName(victim), type: 'death' })
        fetch('http://127.0.0.1:' + (CONFIG.mapPort || 3010) + '/api/mark', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => {})
        log('death marker dropped for', prettyName(victim), 'at', Math.round(dpos.x), Math.round(dpos.z))
      }
      postAlert(text + '\n' + randomTaunt()) // live alert to the (muted) alerts channel
    } else if (kind === 'event' && CONFIG.reportJoinLeave) {
      const who = String((p.parameters && p.parameters[0]) || '').toLowerCase()
      if (who === BOT_NAME) return
      log('EVENT:', text)
      notify(text)
    }
  })

  // Login / logout detection via the server player list.
  client.on('player_list', (p) => {
    const rec = p && p.records
    if (!rec) return
    if (rec.type === 'add') {
      for (const r of (rec.records || [])) {
        if (!global.__plkeys) { global.__plkeys = 1; log('PLAYER_LIST record keys:', Object.keys(r).join(',')) }
        const uuid = r.uuid || r.uniqueId
        const name = r.username || r.name
        if (!uuid || !name) continue
        onlineRoster.set(uuid, name)
        if (name.toLowerCase() === BOT_NAME) botUuid = uuid // capture our own UUID for command origin
        const euid = r.entity_unique_id != null ? r.entity_unique_id : (r.entity_id != null ? r.entity_id : r.unique_id)
        if (euid != null) uidName.set(String(euid), name)
        if (!players.has(uuid)) {
          players.set(uuid, name)
          if (name.toLowerCase() !== BOT_NAME) {
            log('JOIN:', name)
            recordLogin(name) // starts their session clock; tallied in the briefing
            postAlert(name + ' logged in')
          }
        }
      }
    } else if (rec.type === 'remove') {
      for (const r of (rec.records || [])) {
        const uuid = r.uuid || r.uniqueId
        const name = players.get(uuid)
        if (uuid) { players.delete(uuid); onlineRoster.delete(uuid) }
        if (name && name.toLowerCase() !== BOT_NAME) {
          log('LEAVE:', name)
          recordLogout(name) // banks their session time into all-time playtime
          postAlert(name + ' logged off')
        }
      }
    }
  })

  // Position tracking for the live map.
  client.on('start_game', (p) => {
    // NOTE: start_game's dimension field is unreliable here (reports 0 even when in the nether),
    // so we do NOT set currentDim from it. currentDim starts at DIM_ID and only changes on a real
    // change_dimension event.
    if (p) log('GAMEMODE player_gamemode=' + JSON.stringify(p.player_gamemode) + ' world_gamemode=' + JSON.stringify(p.world_gamemode) + ' currentDim=' + currentDim)
    if (p && p.seed != null) { log('WORLD SEED:', String(p.seed)); try { fs.writeFileSync(path.join(__dirname, 'seed.json'), JSON.stringify({ seed: String(p.seed), at: Date.now() })) } catch (_) {} }
    if (p && p.player_position) { botPos = { x: p.player_position.x, y: p.player_position.y, z: p.player_position.z } }
    if (p && typeof p.day_cycle_stop_time === 'number') { log('day_cycle_stop_time:', p.day_cycle_stop_time); if (p.day_cycle_stop_time >= 0) { worldTime = p.day_cycle_stop_time % 24000; worldTimeAt = Date.now() } }
    if (p && p.entity_id != null) botEntityId = p.entity_id
    if (p && p.runtime_entity_id != null) botRuntimeId = p.runtime_entity_id
    log('bot is at', JSON.stringify(botPos), 'entityId', String(botEntityId), 'runtimeId', String(botRuntimeId))
    if (p) log('block_network_ids_are_hashes:', p.block_network_ids_are_hashes, '| checksum:', String(p.block_pallette_checksum))
    // Ask for the largest view distance the realm will allow.
    try { client.write('request_chunk_radius', { chunk_radius: 32, max_radius: 32 }) } catch (_) {}
  })
  client.on('chunk_radius_update', (p) => log('view distance granted:', p.chunk_radius, 'chunks'))
  // ---- terrain mapping ----
  // The realm only sends REAL terrain for chunks within a small simulation
  // radius of the bot; chunks farther out (but still in view) arrive as a flat
  // y63 placeholder. So we only sample the handful of chunks directly under the
  // bot, requesting them once as the bot flies. Real terrain paints a trail
  // along the flight path and accumulates (persisted) into a full map over time.
  const mappedChunks = new Set()  // chunks we've gotten REAL terrain for (don't re-request)
  const lastReq = new Map()       // chunkKey -> last request time (cooldown for un-mapped chunks)
  let subOk = 0, subEmpty = 0     // diagnostic tallies
  const scannedChunks = new Set() // chunks already scanned for nether portals
  const PORTAL_HASHES = new Set([751032985, -1359580157, 674040257]) // portal axis x/z/unknown
  const SUB_DYS = []
  for (let dy = -4; dy <= 19; dy++) SUB_DYS.push(dy) // y -64..319: deep caves/underwater floors, ground, AND sky builds

  function sampleTerrainAroundBot() {
    if (!CONFIG.terrain || !selfPos) return
    const RC = CONFIG.terrainChunkRadius || 3
    const ccx = Math.floor(selfPos.x / 16), ccz = Math.floor(selfPos.z / 16), now = Date.now()
    for (let dz = -RC; dz <= RC; dz++) {
      for (let dx = -RC; dx <= RC; dx++) {
        const cx = ccx + dx, cz = ccz + dz, key = cx + ',' + cz
        if (mappedChunks.has(key)) continue          // already have real terrain here
        if ((lastReq.get(key) || 0) > now - 4000) continue // re-try un-mapped chunks, but not too often
        lastReq.set(key, now)
        try {
          client.write('subchunk_request', {
            dimension: currentDim,
            origin: { x: cx, y: 0, z: cz },
            requests: SUB_DYS.map((dy) => ({ x: 0, y: dy, z: 0 }))
          })
        } catch (_) {}
      }
    }
  }
  setInterval(() => { if (CONFIG.terrain) log('terrain probe: mapped=' + mappedChunks.size + ' chunks, subchunk has_data=' + subOk + ' empty=' + subEmpty + ' botXZ=' + (selfPos ? Math.round(selfPos.x) + ',' + Math.round(selfPos.z) : '?')) }, 10000)

  client.on('subchunk', (p) => {
    if (!CONFIG.terrain || !p.entries) return
    const ox = p.origin ? p.origin.x : 0
    const oz = p.origin ? p.origin.z : 0
    if (CONFIG.captureBlocks && !global.__blk) {
      const dumps = []
      for (const e of p.entries) {
        if (e.heightmap_type === 'has_data' && e.payload && e.payload.length > 16) {
          dumps.push({ dy: e.dy, payload: Buffer.from(e.payload).toString('base64'), heightmap: e.heightmap ? Buffer.from(e.heightmap).toString('base64') : null })
        }
      }
      if (dumps.length) {
        global.__blk = true
        fs.writeFileSync('/tmp/block_sample.json', JSON.stringify({ ox, oz, entries: dumps }))
        log('CAPTURED block payloads at chunk', ox, oz, '| has_data entries:', dumps.length, '| dys:', dumps.map(d => d.dy).join(','))
      }
    }
    // Gather each column's surface HEIGHT and surface BLOCK COLOR from the
    // has_data entries (the surface block sits at localY = heightmap value - 1).
    const cols = new Int16Array(256).fill(-32768) // -32768 = no data for that column
    const colArr = new Uint8Array(256)            // block-color index, 0 = unknown
    let n = 0
    const doScan = CONFIG.scanPortals && !scannedChunks.has(ox + ',' + oz)
    if (doScan) scannedChunks.add(ox + ',' + oz)
    for (const e of p.entries) {
      if (e.heightmap_type !== 'has_data' || !e.heightmap) continue
      const baseY = e.dy * 16, hm = e.heightmap
      let st
      try { st = e.payload ? decodeStorage0(e.payload) : null } catch (_) { st = null }
      for (let i = 0; i < 256; i++) {
        const v = hm[i]
        if (v > 15) continue // 16 = surface higher, 255 = lower
        cols[i] = baseY + v; n++
        if (st) {
          try { colArr[i] = colorIndexForHash(hashAt(st, i % 16, Math.max(0, v - 1), (i >> 4))) } catch (_) {}
        }
      }
    }
    // Portal scan (once per chunk): check EVERY subchunk's palette for a portal
    // hash first (cheap) and only scan the block volume if present.
    if (doScan) {
      const pbs = []
      for (const e of p.entries) {
        if (!e.payload || e.payload.length <= 16) continue
        let st2; try { st2 = decodeStorage0(e.payload) } catch (_) { continue }
        if (!st2 || !st2.pal.some((h) => PORTAL_HASHES.has(h))) continue
        const baseY = e.dy * 16
        for (let ly = 0; ly < 16; ly++) {
          for (let lz = 0; lz < 16; lz++) {
            for (let lx = 0; lx < 16; lx++) {
              const ph = hashAt(st2, lx, ly, lz)
              if (PORTAL_HASHES.has(ph)) {
                const ax = ph === 751032985 ? 'x' : ph === -1359580157 ? 'z' : 'unk'
                const px = ox * 16 + lx, py = baseY + ly, pz = oz * 16 + lz
                log('PORTAL BLOCK', px, py, pz, 'axis', ax)
                pbs.push({ x: px, y: py, z: pz, ax })
              }
            }
          }
        }
      }
      // (nether relay) lock onto the portal centre and walk into it to cross
      if (pbs.length && DIM === 'nether' && currentDim !== DIM_ID && !portalFound) {
        let sx = 0, sz = 0, miny = 1e9
        for (const b of pbs) { sx += b.x; sz += b.z; if (b.y < miny) miny = b.y }
        portalFound = { x: Math.round(sx / pbs.length), y: miny + 1, z: Math.round(sz / pbs.length), axis: pbs[0].ax }
        log('AUTO-ENTRY: portal detected (' + pbs.length + ' blocks), walking into centre', portalFound.x, portalFound.y, portalFound.z)
      }
    }
    // Reject only INCOMPLETE chunks (unloaded wilderness returns no surface data
    // at all). Real water/ocean is flat at sea level and must be KEPT so it shows
    // up blue. Don't mark rejected chunks mapped, so they retry once loaded.
    if (n < 200) { subEmpty++; return }
    mappedChunks.add(ox + ',' + oz); subOk++
    maybePingFar(ox, oz) // alert if this is real terrain far from spawn
    tQueue.push({ cx: ox, cz: oz, arr: cols, col: colArr }) // shipped to the map server
  })
  client.on('add_player', (p) => {
    if (!p || p.runtime_id == null) return
    const pos = p.position || {}
    const nm = p.username || ('player' + p.runtime_id)
    log('PLAYER IN VIEW:', nm, 'at', JSON.stringify(pos))
    tracked.set(p.runtime_id, { name: nm, x: pos.x, y: pos.y, z: pos.z, t: Date.now() })
    noteSeen(nm, pos.x, pos.y, pos.z)
    if (p.unique_id != null) { uidToRid.set(String(p.unique_id), p.runtime_id); uidName.set(String(p.unique_id), nm) }
  })
  client.on('move_player', (p) => {
    if (botRuntimeId != null && p.runtime_id === botRuntimeId) {
      const pos = p.position || {}
      if (typeof pos.x === 'number') {
        botPos = { x: pos.x, y: pos.y, z: pos.z }
        if (selfPos) selfPos = { x: pos.x, y: pos.y, z: pos.z } // accept server correction/teleport
        log('bot moved to', JSON.stringify(botPos))
      }
      return
    }
    const e = tracked.get(p.runtime_id); if (!e) return
    const pos = p.position || {}; e.x = pos.x; e.y = pos.y; e.z = pos.z; e.t = Date.now()
    noteSeen(e.name, e.x, e.y, e.z)
  })
  client.on('move_entity_delta', (p) => {
    const e = tracked.get(p.runtime_entity_id); if (!e) return
    if (typeof p.x === 'number') e.x = p.x
    if (typeof p.y === 'number') e.y = p.y
    if (typeof p.z === 'number') e.z = p.z
    e.t = Date.now()
    noteSeen(e.name, e.x, e.y, e.z)
  })
  client.on('remove_entity', (p) => {
    const rid = uidToRid.get(String(p.entity_id_self))
    if (rid != null) { tracked.delete(rid); uidToRid.delete(String(p.entity_id_self)) }
  })

  // Locator-bar packet: the server pushes EVERY player's position here regardless of distance.
  client.on('set_time', (p) => { if (p && typeof p.time === 'number') { worldTime = p.time; worldTimeAt = Date.now() } })
  client.on('player_location', (p) => {
    if (!p || p.type !== 'coordinates' || !p.position) return
    const uid = String(p.entity_unique_id)
    const nm = uidName.get(uid)
    plocCount++
    if (plocCount <= 20) log('PLAYER_LOCATION uid', uid, 'pos', Math.round(p.position.x) + ',' + Math.round(p.position.z), 'name', nm || '(unknown)')
    if (nm && nm.toLowerCase() !== BOT_NAME) noteSeen(nm, p.position.x, p.position.y, p.position.z)
  })
  client.on('change_dimension', (p) => {
    if (p && typeof p.dimension === 'number') currentDim = p.dimension
    log('=== CHANGE_DIMENSION === now in dim', currentDim, JSON.stringify(p))
    if (DIM === 'nether' && currentDim === DIM_ID) {
      netherEntered = true
      const tp = CONFIG.netherTp || [0, 110, 0]
      if (p && p.position) selfPos = { x: p.position.x, y: p.position.y, z: p.position.z }
      else selfPos = { x: tp[0], y: tp[1], z: tp[2] }
      botPos = { x: selfPos.x, y: selfPos.y, z: selfPos.z }
      log('IN THE NETHER at', JSON.stringify(selfPos), '- mapping begins')
    }
  })
  client.on('error', (e) => bail('error: ' + (e?.message || e)))
  client.on('kick', (d) => bail('kick: ' + JSON.stringify(d)))
  client.on('close', () => bail('close'))
}

// Feed the standalone map server.
setInterval(postState, 1000)
if (CONFIG.terrain) setInterval(flushTerrain, 400)

// Gate the connect on the night-hold: if we recently quit for night, stay offline
// (process alive, just not joined) until the hold expires, then rejoin and re-check.
function launch () {
  let left = 0
  try { const h = JSON.parse(fs.readFileSync(NIGHT_HOLD_FILE, 'utf8')); left = (h.until || 0) - Date.now() } catch (_) {}
  if (left > 0) {
    log('night-hold: ' + Math.round(left / 1000) + 's before reconnecting (letting players sleep)')
    setTimeout(launch, Math.min(left, 30000))
    return
  }
  try { if (fs.existsSync(NIGHT_HOLD_FILE)) fs.unlinkSync(NIGHT_HOLD_FILE) } catch (_) {}
  start()
}
launch()
