// Consolidated Discord bot: /realm controls (alerts/summary/status) + a voice
// music bot with a shared per-server queue. Audio comes from YouTube via yt-dlp;
// Spotify track/playlist/album links are resolved to song names via the Spotify
// API and then played from YouTube (Spotify audio itself can't be streamed).
const fs = require('fs')
const path = require('path')
const { spawn, execSync } = require('child_process')
const { Client, GatewayIntentBits } = require('discord.js')
const { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, StreamType, getVoiceConnection } = require('@discordjs/voice')

const log = (...a) => console.log(new Date().toISOString(), '[bot]', ...a)
const HERE = __dirname
const ALERTS_FILE = path.join(HERE, 'alerts.json')
const BRIEF_FILE = path.join(HERE, 'briefing.json')
const TRIGGER_FILE = path.join(HERE, 'briefing.trigger')
const YTDLP = process.env.YTDLP || path.join(process.env.HOME, '.local/bin/yt-dlp')
const CLAUDE_BIN = process.env.CLAUDE_BIN || path.join(process.env.HOME, '.local/bin/claude')

function envOrPass (envName, passName) {
  if (process.env[envName]) return process.env[envName].trim()
  try { return execSync('pass show ' + passName, { encoding: 'utf8' }).trim() } catch (_) { return null }
}
const TOKEN = envOrPass('DISCORD_BOT_TOKEN', 'minecraft/discord-bot-token')
if (!TOKEN) { log('no bot token; exiting'); process.exit(0) }
const APP_ID = Buffer.from(TOKEN.split('.')[0], 'base64').toString('utf8')
const SPOTIFY_ID = process.env.SPOTIFY_ID || null
const SPOTIFY_SECRET = process.env.SPOTIFY_SECRET || null
const MAP_PUBLIC_URL = process.env.MAP_PUBLIC_URL || 'http://localhost:3010' // public URL of the map server, shown in pin replies

function readJSON (f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (_) { return {} } }
function writeJSON (f, o) { try { fs.writeFileSync(f, JSON.stringify(o, null, 2)) } catch (_) {} }
const MARKERS_FILE = path.join(__dirname, 'markers.json')
function readMarkers () { try { return JSON.parse(fs.readFileSync(MARKERS_FILE, 'utf8')) } catch (_) { return [] } }
function writeMarkers (m) { try { fs.writeFileSync(MARKERS_FILE, JSON.stringify(m)) } catch (_) {} }
function addMarker (x, z, note, by, y) {
  const m = readMarkers(); const id = m.reduce((a, b) => Math.max(a, b.id || 0), 0) + 1
  m.push({ id, x: Math.round(x), z: Math.round(z), y: (y == null ? null : Math.round(y)), note: String(note || '').slice(0, 140), by: by || null, t: Date.now() })
  writeMarkers(m); return id
}

// ---- photo -> map point: a "map-photos" channel where screenshots become pins ----
let photoChannelId = null, lastPhotoId = null
function claudeVision (fp) {
  return new Promise((res) => {
    const prompt = 'Read the image at ' + fp + ' . It is a Minecraft screenshot. Do two things: (1) read the player coordinates shown on screen ("Position: X, Y, Z", an F3/debug overlay, or a coords HUD); (2) describe the main point of interest in the scene in 2 to 6 words for a map label, e.g. "natural nether portal", "village", "enchanting room", "iron farm", "ocean monument", "mountain base", "stronghold", "mineshaft", "blaze/XP farm". Output ONLY one line of minified JSON and nothing else: {"x":<int>,"y":<int>,"z":<int>,"label":"<your scene description>"} . If you cannot find coordinates, output {"error":"no coords"}.'
    const p = spawn(CLAUDE_BIN, ['-p', prompt, '--allowedTools', 'Read'], { timeout: 110000 })
    let o = ''; p.stdout.on('data', (d) => { o += d }); p.on('error', () => res(null))
    p.on('close', () => { const mm = o.match(/\{[\s\S]*?\}/); let j = null; try { j = JSON.parse(mm[0]) } catch (_) {} res(j) })
  })
}
async function ensurePhotoChannel (guildId) {
  const chans = (await api('GET', '/guilds/' + guildId + '/channels')) || []
  let ch = chans.find((c) => c.type === 0 && c.name === 'map-photos')
  if (!ch) { ch = await api('POST', '/guilds/' + guildId + '/channels', { name: 'map-photos', type: 0, topic: 'Post a screenshot with coordinates visible (add a caption for context) and I will pin it on the map' }); log('created map-photos channel') }
  if (ch) { photoChannelId = ch.id; if (lastPhotoId == null) { const ms = await api('GET', '/channels/' + ch.id + '/messages?limit=1'); lastPhotoId = (Array.isArray(ms) && ms[0] && ms[0].id) || '0' } }
}
function photoReply (m, content) { return api('POST', '/channels/' + m.channel_id + '/messages', { content, message_reference: { message_id: m.id } }) }
async function pollPhotos () {
  if (!photoChannelId) return
  const ms = await api('GET', '/channels/' + photoChannelId + '/messages?after=' + lastPhotoId + '&limit=10')
  if (!Array.isArray(ms) || !ms.length) return
  ms.sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const m of ms) {
    lastPhotoId = m.id
    if (m.author && m.author.bot) continue
    const img = (m.attachments || []).find((a) => /image/.test(a.content_type || '') || /\.(png|jpe?g|webp|gif)$/i.test(a.filename || ''))
    if (!img) continue
    const fp = '/tmp/mapphoto-' + m.id + '.png'
    try {
      fs.writeFileSync(fp, Buffer.from(await (await fetch(img.url)).arrayBuffer()))
      const v = await claudeVision(fp)
      try { fs.unlinkSync(fp) } catch (_) {}
      if (!v || typeof v.x !== 'number' || typeof v.z !== 'number') { photoReply(m, "I couldn't read coordinates off that screenshot - make sure the X/Y/Z are visible."); continue }
      const note = (m.content && m.content.trim()) || (v.label && String(v.label).trim()) || null
      if (!note) { photoReply(m, 'Got coords X ' + v.x + ', Z ' + v.z + ' but no context - add a caption describing what is here and repost (or use /mark).'); continue }
      const id = addMarker(v.x, v.z, note, (m.author && m.author.username) || 'photo', v.y)
      photoReply(m, 'Pinned #' + id + ': ' + note + ' at X ' + v.x + (v.y != null ? ', Y ' + v.y : '') + ', Z ' + v.z + '\n' + MAP_PUBLIC_URL + '')
    } catch (e) { try { fs.unlinkSync(fp) } catch (_) {} photoReply(m, 'Error reading that photo: ' + e.message) }
  }
}
function api (method, route, body) {
  return fetch('https://discord.com/api/v10' + route, { method, headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async (r) => { const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null } catch (_) {} if (!r.ok) log('API', method, route, r.status, t.slice(0, 140)); return j }).catch((e) => { log('API err', e.message); return null })
}

// ---- Spotify link -> track names (client credentials; metadata only) ----
let spTok = null, spExp = 0
async function spotifyToken () {
  if (!SPOTIFY_ID || !SPOTIFY_SECRET) return null
  if (spTok && Date.now() < spExp) return spTok
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(SPOTIFY_ID + ':' + SPOTIFY_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' }).then((x) => x.json()).catch(() => null)
  if (!r || !r.access_token) return null
  spTok = r.access_token; spExp = Date.now() + (r.expires_in - 60) * 1000; return spTok
}
async function sp (p) { const t = await spotifyToken(); if (!t) return null; return fetch('https://api.spotify.com/v1' + p, { headers: { Authorization: 'Bearer ' + t } }).then((r) => r.ok ? r.json() : null).catch(() => null) }
function trackItem (t) { const who = (t.artists || []).map((a) => a.name).join(', '); return { display: t.name + (who ? ' - ' + who : ''), source: 'ytsearch1:' + t.name + ' ' + who } }
async function resolveSpotify (url) {
  const m = url.match(/(track|playlist|album)[/:]([A-Za-z0-9]+)/); if (!m) return []
  const type = m[1], id = m[2], out = []
  if (type === 'track') { const t = await sp('/tracks/' + id); if (t) out.push(trackItem(t)) }
  else if (type === 'playlist') { const d = await sp('/playlists/' + id + '/tracks?limit=75'); (d && d.items || []).forEach((it) => { if (it.track && it.track.name) out.push(trackItem(it.track)) }) }
  else if (type === 'album') { const d = await sp('/albums/' + id + '/tracks?limit=50'); (d && d.items || []).forEach((t) => { if (t.name) out.push(trackItem(t)) }) }
  return out
}
async function resolveQuery (q) {
  q = q.trim()
  if (/open\.spotify\.com|spotify:/.test(q)) { if (!SPOTIFY_ID) return { err: 'Spotify links need credentials set up first - paste a song name or YouTube link for now.' }; return { items: await resolveSpotify(q) } }
  if (/youtu\.be|youtube\.com/.test(q)) return { items: [{ display: q, source: q }] }
  return { items: [{ display: q, source: 'ytsearch1:' + q }] }
}

// ---- per-guild music state ----
const guilds = new Map()
function gm (id) { if (!guilds.has(id)) guilds.set(id, { queue: [], player: null, conn: null, current: null, textId: null, vol: 0.2, resource: null }); return guilds.get(id) }
function sendText (g, msg) { const ch = client.channels.cache.get(g.textId); if (ch) ch.send(msg).catch(() => {}) }
function playNext (gid) {
  const g = gm(gid); const item = g.queue.shift()
  if (!item) { g.current = null; return }
  g.current = item
  const proc = spawn(YTDLP, ['-f', 'bestaudio/best', '-o', '-', '--no-playlist', '--quiet', '--no-warnings', item.source], { stdio: ['ignore', 'pipe', 'ignore'] })
  proc.on('error', (e) => { log('yt-dlp spawn error', e.message) })
  const resource = createAudioResource(proc.stdout, { inputType: StreamType.Arbitrary, inlineVolume: true })
  if (resource.volume) resource.volume.setVolume(g.vol == null ? 0.2 : g.vol)
  g.resource = resource
  g.player.play(resource)
  sendText(g, 'Now playing: ' + item.display)
}
function ensureVoice (interaction) {
  const vc = interaction.member && interaction.member.voice && interaction.member.voice.channel
  if (!vc) return null
  const g = gm(interaction.guildId)
  if (!g.conn || g.conn.state.status === VoiceConnectionStatus.Destroyed) {
    g.conn = joinVoiceChannel({ channelId: vc.id, guildId: interaction.guildId, adapterCreator: interaction.guild.voiceAdapterCreator })
    g.player = createAudioPlayer()
    g.conn.subscribe(g.player)
    g.player.on(AudioPlayerStatus.Idle, () => playNext(interaction.guildId))
    g.player.on('error', (e) => { log('player error', e.message); playNext(interaction.guildId) })
  }
  return g
}

// ---- alerts channel + webhook (ported) ----
async function ensureGuild (guildId) {
  const a = readJSON(ALERTS_FILE)
  if (!a.webhook) {
    const chans = (await api('GET', '/guilds/' + guildId + '/channels')) || []
    let ch = chans.find((c) => c.type === 0 && c.name === 'realm-alerts')
    if (!ch) { ch = await api('POST', '/guilds/' + guildId + '/channels', { name: 'realm-alerts', type: 0, topic: 'Realm login/death alerts - mute to silence' }) }
    if (ch) { const hooks = (await api('GET', '/channels/' + ch.id + '/webhooks')) || []; let wh = hooks.find((h) => h.name === 'Realm Alerts'); if (!wh) wh = await api('POST', '/channels/' + ch.id + '/webhooks', { name: 'Realm Alerts' }); if (wh && wh.token) { a.webhook = 'https://discord.com/api/webhooks/' + wh.id + '/' + wh.token; if (a.enabled === undefined) a.enabled = true; writeJSON(ALERTS_FILE, a) } }
  }
}

const COMMANDS = [
  { name: 'play', description: 'Play a song or playlist in your voice channel', options: [{ type: 3, name: 'query', description: 'Song name, YouTube link, or Spotify track/playlist/album link', required: true }] },
  { name: 'skip', description: 'Skip the current song' },
  { name: 'queue', description: 'Show the music queue' },
  { name: 'np', description: 'Show what is playing now' },
  { name: 'pause', description: 'Pause playback' },
  { name: 'resume', description: 'Resume playback' },
  { name: 'stop', description: 'Stop, clear the queue, and leave voice' },
  { name: 'volume', description: 'Set music volume (0-200%, default 50)', options: [{ type: 4, name: 'percent', description: '0 to 200', required: true, min_value: 0, max_value: 200 }] },
  { name: 'mark', description: 'Drop a note pin on the realm map', options: [
    { type: 4, name: 'x', description: 'X coordinate', required: true },
    { type: 4, name: 'z', description: 'Z coordinate', required: true },
    { type: 3, name: 'note', description: 'What is here (e.g. "natural portal")', required: true },
    { type: 4, name: 'y', description: 'Y coordinate (optional)', required: false }
  ] },
  { name: 'marks', description: 'List all map markers' },
  { name: 'unmark', description: 'Remove a map marker by id', options: [{ type: 4, name: 'id', description: 'Marker id (from /marks)', required: true }] },
  { name: 'markphoto', description: 'Add a map pin from a screenshot (reads the coords off the image)', options: [
    { type: 11, name: 'image', description: 'Screenshot with coordinates visible on screen', required: true },
    { type: 3, name: 'note', description: 'What is here (optional - I will guess from the image if omitted)', required: false }
  ] },
  { name: 'realm', description: 'Realm bot controls', options: [
    { type: 1, name: 'alerts', description: 'Turn login/death alerts on or off', options: [{ type: 3, name: 'state', description: 'on or off', required: true, choices: [{ name: 'on', value: 'on' }, { name: 'off', value: 'off' }] }] },
    { type: 1, name: 'summary', description: 'Post the daily summary now' },
    { type: 1, name: 'maprun', description: 'Wide mapping run: spiral out to ~25k to catch missed terrain', options: [{ type: 3, name: 'state', description: 'on or off', required: true, choices: [{ name: 'on', value: 'on' }, { name: 'off', value: 'off' }] }] },
    { type: 1, name: 'status', description: 'Show alerts + briefing status' }
  ] }
]

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] })

client.once('ready', () => { log('ready as', client.user.tag, '| guilds:', client.guilds.cache.size); client.guilds.cache.forEach((g) => setup(g.id)) })
// a photo posted in #map-photos -> read coords off it + use the caption as context -> pin it
client.on('messageCreate', async (msg) => {
  try {
    if (!photoChannelId || msg.channelId !== photoChannelId || (msg.author && msg.author.bot)) return
    const att = [...msg.attachments.values()].find((a) => /image/.test(a.contentType || '') || /\.(png|jpe?g|webp|gif)$/i.test(a.name || ''))
    if (!att) return
    const fp = '/tmp/mapphoto-' + msg.id + '.png'
    try {
      fs.writeFileSync(fp, Buffer.from(await (await fetch(att.url)).arrayBuffer()))
      const v = await claudeVision(fp)
      try { fs.unlinkSync(fp) } catch (_) {}
      if (!v || typeof v.x !== 'number' || typeof v.z !== 'number') return msg.reply("I couldn't read coordinates off that screenshot - make sure the X/Y/Z are visible on screen.")
      const caption = (msg.content && msg.content.trim()) || ''
      const label = (v.label && String(v.label).trim()) || ''
      const note = caption || label || 'point of interest'
      const id = addMarker(v.x, v.z, note, msg.author.username, v.y)
      return msg.reply('Pinned #' + id + ': ' + note + (caption ? '' : ' (estimated from the photo)') + ' at X ' + v.x + (v.y != null ? ', Y ' + v.y : '') + ', Z ' + v.z + '\n' + MAP_PUBLIC_URL + '')
    } catch (e) { try { fs.unlinkSync(fp) } catch (_) {} return msg.reply('Error reading that photo: ' + e.message) }
  } catch (_) {}
})
client.on('guildCreate', (g) => setup(g.id))
async function setup (gid) { await ensureGuild(gid); await ensurePhotoChannel(gid); await api('PUT', '/applications/' + APP_ID + '/guilds/' + gid + '/commands', COMMANDS); log('commands registered for', gid) }

client.on('interactionCreate', async (i) => {
  if (!i.isChatInputCommand()) return
  try {
    if (i.commandName === 'play') {
      const g = ensureVoice(i)
      if (!g) return i.reply({ content: 'Join a voice channel first.', ephemeral: true })
      g.textId = i.channelId
      await i.deferReply()
      const q = i.options.getString('query')
      const res = await resolveQuery(q)
      if (res.err) return i.editReply(res.err)
      const items = res.items || []
      if (!items.length) return i.editReply('Nothing found for that.')
      const wasIdle = !g.current
      g.queue.push(...items)
      if (wasIdle) playNext(i.guildId)
      return i.editReply((wasIdle ? 'Playing: ' : 'Queued: ') + items[0].display + (items.length > 1 ? '  (+' + (items.length - 1) + ' more)' : ''))
    }
    const g = gm(i.guildId)
    if (i.commandName === 'skip') { if (g.player) g.player.stop(); return i.reply('Skipped.') }
    if (i.commandName === 'pause') { if (g.player) g.player.pause(); return i.reply('Paused.') }
    if (i.commandName === 'volume') { const pct = i.options.getInteger('percent'); g.vol = Math.max(0, Math.min(200, pct)) / 100; if (g.resource && g.resource.volume) g.resource.volume.setVolume(g.vol); return i.reply('Volume set to ' + Math.round(g.vol * 100) + '%.') }
    if (i.commandName === 'resume') { if (g.player) g.player.unpause(); return i.reply('Resumed.') }
    if (i.commandName === 'np') { return i.reply(g.current ? 'Now playing: ' + g.current.display : 'Nothing playing.') }
    if (i.commandName === 'queue') {
      const lines = [g.current ? '▶ ' + g.current.display : 'Nothing playing.']
      g.queue.slice(0, 15).forEach((it, n) => lines.push((n + 1) + '. ' + it.display))
      if (g.queue.length > 15) lines.push('...and ' + (g.queue.length - 15) + ' more')
      return i.reply(lines.join('\n'))
    }
    if (i.commandName === 'stop') { g.queue = []; if (g.player) g.player.stop(); const c = getVoiceConnection(i.guildId); if (c) c.destroy(); g.conn = null; g.current = null; return i.reply('Stopped and left.') }
    if (i.commandName === 'mark') {
      const x = i.options.getInteger('x'), z = i.options.getInteger('z'), note = i.options.getString('note'), y = i.options.getInteger('y')
      const id = addMarker(x, z, note, i.user.username, y)
      return i.reply('Pinned #' + id + ' at X ' + x + (y != null ? ', Y ' + y : '') + ', Z ' + z + ' - ' + note + '\n' + MAP_PUBLIC_URL + '')
    }
    if (i.commandName === 'marks') {
      const m = readMarkers()
      if (!m.length) return i.reply({ content: 'No markers yet. Use /mark to add one.', ephemeral: true })
      return i.reply({ content: m.slice(0, 25).map((k) => '#' + k.id + '  (' + k.x + ', ' + k.z + ')  ' + k.note + (k.by ? '  - ' + k.by : '')).join('\n'), ephemeral: true })
    }
    if (i.commandName === 'unmark') {
      const id = i.options.getInteger('id'); const before = readMarkers(); const after = before.filter((k) => k.id !== id); writeMarkers(after)
      return i.reply({ content: after.length < before.length ? 'Removed marker #' + id : 'No marker #' + id + ' found', ephemeral: true })
    }
    if (i.commandName === 'markphoto') {
      const att = i.options.getAttachment('image'); const note = i.options.getString('note')
      if (!att || !att.url) return i.reply({ content: 'Attach a screenshot with the coordinates visible.', ephemeral: true })
      await i.deferReply()
      const fp = '/tmp/markphoto-' + i.id + '.png'
      try {
        fs.writeFileSync(fp, Buffer.from(await (await fetch(att.url)).arrayBuffer()))
        const prompt = 'Read the image at ' + fp + ' . It is a Minecraft screenshot. Do two things: (1) read the player coordinates shown on screen ("Position: X, Y, Z", an F3/debug overlay, or a coords HUD); (2) describe the main point of interest in the scene in 2 to 6 words for a map label, e.g. "natural nether portal", "village", "enchanting room", "iron farm", "ocean monument", "mountain base", "stronghold", "mineshaft", "blaze/XP farm". Output ONLY one line of minified JSON and nothing else: {"x":<int>,"y":<int>,"z":<int>,"label":"<your scene description>"} . If you cannot find coordinates, output {"error":"no coords"}.'
        const out = await new Promise((res) => {
          const p = spawn(CLAUDE_BIN, ['-p', prompt, '--allowedTools', 'Read'], { timeout: 110000 })
          let o = ''; p.stdout.on('data', (d) => { o += d }); p.on('close', () => res(o)); p.on('error', () => res(''))
        })
        try { fs.unlinkSync(fp) } catch (_) {}
        const mm = out.match(/\{[\s\S]*?\}/); let j = null; try { j = JSON.parse(mm[0]) } catch (_) {}
        if (!j || typeof j.x !== 'number' || typeof j.z !== 'number') return i.editReply("I couldn't read coordinates off that image. Make sure the X/Y/Z are visible, or use /mark with the numbers.")
        const finalNote = (note && note.trim()) || (j.label && String(j.label).trim()) || 'point of interest'
        const id = addMarker(j.x, j.z, finalNote, i.user.username, j.y)
        return i.editReply('Pinned #' + id + ' at X ' + j.x + (j.y != null ? ', Y ' + j.y : '') + ', Z ' + j.z + ' - ' + finalNote + '\n' + MAP_PUBLIC_URL + '')
      } catch (e) { try { fs.unlinkSync(fp) } catch (_) {} return i.editReply('Error reading that photo: ' + e.message) }
    }
    if (i.commandName === 'realm') {
      const sub = i.options.getSubcommand()
      if (sub === 'alerts') { const a = readJSON(ALERTS_FILE); a.enabled = i.options.getString('state') === 'on'; writeJSON(ALERTS_FILE, a); return i.reply({ content: 'Live alerts are now ' + (a.enabled ? 'ON' : 'OFF (silenced)') + '.', ephemeral: true }) }
      if (sub === 'summary') { try { fs.writeFileSync(TRIGGER_FILE, '1') } catch (_) {} return i.reply({ content: 'Posting the daily summary now...', ephemeral: true }) }
      if (sub === 'maprun') { const on = i.options.getString('state') === 'on'; try { fs.writeFileSync(path.join(__dirname, 'maprun.json'), JSON.stringify({ on })) } catch (_) {} return i.reply({ content: on ? 'Mapping run ON - the bot is spiraling out to ~25k to map far ground. /realm maprun off to stop.' : 'Mapping run OFF - back to roaming your markers.', ephemeral: true }) }
      if (sub === 'status') { const a = readJSON(ALERTS_FILE), b = readJSON(BRIEF_FILE), mr = readJSON(path.join(__dirname, 'maprun.json')); return i.reply({ content: 'Alerts: ' + (a.enabled === false ? 'OFF' : 'ON') + '\nDaily briefing: ' + (b.enabled === false ? 'OFF' : 'ON at ' + (b.hour == null ? 9 : b.hour) + ':00 CT') + '\nMapping run: ' + (mr.on ? 'ON' : 'OFF'), ephemeral: true }) }
    }
  } catch (e) { log('interaction error', e.message); try { i.reply({ content: 'Error: ' + e.message, ephemeral: true }) } catch (_) {} }
})

client.on('error', (e) => log('client error', e.message))
log('music-bot starting (app ' + APP_ID + ', spotify ' + (SPOTIFY_ID ? 'on' : 'off') + ')')
client.login(TOKEN)
