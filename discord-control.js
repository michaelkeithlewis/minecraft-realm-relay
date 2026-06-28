// Discord control bot for the Realm relay. A send-only webhook can't RECEIVE
// commands, so this keeps a gateway connection (bot token) to:
//  - auto-create a muted "realm-alerts" channel + webhook on invite (-> alerts.json)
//  - serve /realm alerts on|off  /realm summary  /realm status
// The relay reads alerts.json (toggle + webhook) and watches briefing.trigger.
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const API = 'https://discord.com/api/v10'
const ALERTS_FILE = path.join(__dirname, 'alerts.json')
const BRIEF_FILE = path.join(__dirname, 'briefing.json')
const TRIGGER_FILE = path.join(__dirname, 'briefing.trigger')
const log = (...a) => console.log(new Date().toISOString(), '[discord]', ...a)

function getToken () {
  if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN.trim()
  try { return execSync('pass show minecraft/discord-bot-token', { encoding: 'utf8' }).trim() } catch (_) { return null }
}
const TOKEN = getToken()
if (!TOKEN) { log('no bot token (env DISCORD_BOT_TOKEN or pass minecraft/discord-bot-token); exiting'); process.exit(0) }
const APP_ID = Buffer.from(TOKEN.split('.')[0], 'base64').toString('utf8') // bot user id == app id

function api (method, route, body) {
  return fetch(API + route, {
    method,
    headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  }).then(async (r) => {
    const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null } catch (_) {}
    if (!r.ok) { log('API', method, route, '->', r.status, txt.slice(0, 160)); return null }
    return j
  }).catch((e) => { log('API err', method, route, e.message); return null })
}
function readJSON (f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (_) { return {} } }
function writeJSON (f, o) { try { fs.writeFileSync(f, JSON.stringify(o, null, 2)) } catch (_) {} }

const ALERTS_CH = 'realm-alerts'
const CMD = {
  name: 'realm', description: 'Realm bot controls',
  options: [
    { type: 1, name: 'alerts', description: 'Turn live login/death alerts on or off', options: [
      { type: 3, name: 'state', description: 'on or off', required: true, choices: [{ name: 'on', value: 'on' }, { name: 'off', value: 'off' }] }
    ] },
    { type: 1, name: 'summary', description: 'Post the daily summary right now' },
    { type: 1, name: 'status', description: 'Show alerts + briefing status' }
  ]
}

async function ensureGuild (guildId) {
  const a = readJSON(ALERTS_FILE)
  if (!a.webhook) {
    const chans = (await api('GET', `/guilds/${guildId}/channels`)) || []
    let ch = chans.find((c) => c.type === 0 && c.name === ALERTS_CH)
    if (!ch) { ch = await api('POST', `/guilds/${guildId}/channels`, { name: ALERTS_CH, type: 0, topic: 'Realm login/death alerts - mute this channel to silence notifications' }); log('created channel', ch && ch.id) }
    if (ch) {
      const hooks = (await api('GET', `/channels/${ch.id}/webhooks`)) || []
      let wh = hooks.find((h) => h.name === 'Realm Alerts')
      if (!wh) wh = await api('POST', `/channels/${ch.id}/webhooks`, { name: 'Realm Alerts' })
      if (wh && wh.id && wh.token) { a.webhook = `https://discord.com/api/webhooks/${wh.id}/${wh.token}`; if (a.enabled === undefined) a.enabled = true; writeJSON(ALERTS_FILE, a); log('alerts webhook ready in', ch.id) }
    }
  }
  const r = await api('PUT', `/applications/${APP_ID}/guilds/${guildId}/commands`, [CMD])
  log('registered /realm for guild', guildId, r ? 'ok' : 'FAILED')
}

function respond (id, token, content) { return api('POST', `/interactions/${id}/${token}/callback`, { type: 4, data: { content, flags: 64 } }) }
function handleInteraction (d) {
  if (d.type !== 2) return
  const sub = (d.data && d.data.options && d.data.options[0]) || {}
  if (sub.name === 'alerts') {
    const state = (sub.options && sub.options[0] && sub.options[0].value) || 'on'
    const a = readJSON(ALERTS_FILE); a.enabled = (state === 'on'); writeJSON(ALERTS_FILE, a)
    return respond(d.id, d.token, 'Live login/death alerts are now ' + (a.enabled ? 'ON' : 'OFF (silenced)') + '.')
  }
  if (sub.name === 'summary') { try { fs.writeFileSync(TRIGGER_FILE, '1') } catch (_) {} return respond(d.id, d.token, 'Posting the daily summary now...') }
  if (sub.name === 'status') {
    const a = readJSON(ALERTS_FILE); const b = readJSON(BRIEF_FILE)
    return respond(d.id, d.token, 'Alerts: ' + (a.enabled === false ? 'OFF' : 'ON') + '\nDaily briefing: ' + (b.enabled === false ? 'OFF' : ('ON at ' + (b.hour == null ? 9 : b.hour) + ':00 CT')))
  }
}

let ws, hb, lastSeq = null
function connect () {
  ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json')
  ws.onopen = () => log('gateway open')
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data) } catch (_) { return }
    if (m.s != null) lastSeq = m.s
    if (m.op === 10) {
      const iv = m.d.heartbeat_interval
      if (hb) clearInterval(hb)
      setTimeout(() => { try { ws.send(JSON.stringify({ op: 1, d: lastSeq })) } catch (_) {} }, iv * Math.random())
      hb = setInterval(() => { try { ws.send(JSON.stringify({ op: 1, d: lastSeq })) } catch (_) {} }, iv)
      ws.send(JSON.stringify({ op: 2, d: { token: TOKEN, intents: 1, properties: { os: 'linux', browser: 'realm', device: 'realm' } } }))
    } else if (m.op === 0) {
      if (m.t === 'READY') log('ready as', m.d.user && m.d.user.username, '| in', (m.d.guilds || []).length, 'guild(s)')
      else if (m.t === 'GUILD_CREATE') { log('guild available', m.d.id); ensureGuild(m.d.id) }
      else if (m.t === 'INTERACTION_CREATE') handleInteraction(m.d)
    } else if (m.op === 7 || m.op === 9) { log('reconnect (op', m.op + ')'); try { ws.close() } catch (_) {} }
  }
  ws.onclose = (e) => { log('gateway closed', e && e.code); if (hb) clearInterval(hb); setTimeout(connect, 3000) }
  ws.onerror = (e) => log('gateway error', (e && e.message) || '')
}
log('discord-control starting (app ' + APP_ID + ')')
connect()
