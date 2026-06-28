# minecraft-realm-relay

A live, top-down web map of a Minecraft **Bedrock Realm**, driven by a headless
bot that joins the Realm, walks around, and streams what it sees to a browser
map in real time: player positions, terrain, death locations, and custom points
of interest. It also includes an optional Discord bot for dropping map pins from
chat, and a Nether tab with portal-link projection and seed-based structure
prediction.

This repo is shared as a reference for **how to connect to a Bedrock Realm over
NetherNet from Node.js** and build useful tooling on top of it. It is not an
official product and is not affiliated with Mojang or Microsoft. Use it on a
Realm you own or administer.

![map preview](docs/preview.png)

## Why this is non-trivial

Modern Bedrock Realms do not accept plain RakNet/UDP connections the way a LAN
server does. They negotiate a peer-to-peer **WebRTC** session through Microsoft's
signalling service ("NetherNet"), and the Minecraft packet stream runs *inside*
that WebRTC data channel. A few consequences shape the whole design:

- You authenticate with a real Microsoft/Xbox account (device-code flow) and use
  the Realms API to fetch the connection address, then dial it over WebRTC.
- Because WebRTC already encrypts the channel with DTLS, the Minecraft layer
  rides **unencrypted** inside it. Batches are just length-prefixed, optionally
  deflate-compressed packet blobs.
- WebRTC data-channel messages are chunked into segments that must be
  reassembled before you can decode a Minecraft batch.

The heavy lifting is done by [`bedrockx`](https://github.com/thejfkvis/BedrockX),
which implements the NetherNet transport. This project sits on top of it.

## Architecture

Two long-running Node processes plus an optional Discord bot:

```
  Microsoft/Xbox auth (device code)
            |
            v
  +------------------------+        POST localhost:3011         +----------------------+
  |     relay-realm.js     |  --- /ingest/state  ----------->   |     map-server.js    |
  |  (the bot)             |  --- /ingest/terrain ---------->   |  (map + HTTP server) |
  |  - joins the Realm     |                                    |  - owns terrain store|
  |  - patrols / follows   |  <--  /api/goto, /api/mark  -----  |  - serves the web map|
  |  - reads chunks/pos    |                                    |  - port 3010 (public)|
  |  - detects deaths      |                                    +----------------------+
  +------------------------+                                              ^
            ^                                                             |
            |  (optional)                                          browser / phone
  +------------------------+
  |     music-bot.js       |  Discord: drop pins from chat or photos, play music
  +------------------------+
```

Splitting the bot from the map server keeps the map alive (and the large terrain
grid in memory) even when the bot reconnects, and lets the bot crash/restart
without dropping anyone's browser session.

## Features

- **Live players and bot** on a pannable, zoomable canvas map.
- **Terrain mapping**: the bot samples loaded chunks as it patrols and builds a
  persistent top-down height/color grid (`terrain.js`, colors in
  `blockcolors.js` / `subchunkblocks.js`).
- **Death markers**: when a player dies, a marker is dropped at their last known
  position. Death markers expire after 24 hours.
- **Points of interest**: tag any spot from the map (press Enter at the center
  crosshair, or type coordinates and press Enter twice) or from Discord.
- **Nether tab**: a separate map for the Nether, with a **portal-link overlay**
  that projects Nether points onto the Overworld at the 8:1 portal ratio so you
  can see roughly where portals should connect.
- **Seed-based structure prediction**: `capture-chunkbase.js` screenshots
  Chunkbase's predicted structure map for your Realm seed and serves it as an
  in-map overlay. (Bedrock's structure-generation algorithm is not portably
  reimplemented anywhere, so this uses Chunkbase's renderer via a headless
  browser rather than computing it locally.)
- **Layer toggles** for points, deaths, players, the bot, and the portal overlay.
- **Discord integration** (optional): drop a pin by chatting coordinates or
  posting a screenshot, and a music player for voice channels.

## Honest limitations

These are documented in more detail in
[`COMMAND_CHANNEL_FINDINGS.md`](COMMAND_CHANNEL_FINDINGS.md):

- **Server commands cannot be driven from this client.** Sending a
  `command_request` (e.g. `/tp`) over NetherNet is rejected by the Realm even
  with a byte-perfect packet. The bot navigates by walking, not teleporting.
- **The Nether does not stream terrain reliably** to a passive observing client,
  so the Nether map is sparse and is mostly useful for manual point tagging and
  portal-link projection rather than auto-generated terrain.

## Setup

Requires Node 18+ and a Microsoft account that has access to the Realm.

```bash
npm install
# apply the resiliency patches (recommended) - see PATCHES.md
cp config.example.json config.json
# edit config.json: set realmId or realmInvite, botName, account
```

On first run the bot prints a device-code login link. Sign in with the bot's
Microsoft account, approve, and the token is cached in `auth-cache/` (gitignored).
The account must already be invited to the Realm.

```bash
node map-server.js     # starts the map on http://localhost:3010
node relay-realm.js    # starts the bot; it joins the Realm and begins mapping
```

For a persistent deployment, see the unit files in `systemd/` (edit the user and
paths first).

### Configuration

`config.json` is read by the bot. Key fields:

- `realmId` / `realmInvite` - which Realm to join (one or the other).
- `account` - the Microsoft account email used for the device-code login.
- `botName` - the bot's gamertag (used to identify itself on the map).
- `notify` - optional alerting. Set `type` to `discord` (with `discordWebhook`),
  `telegram` (with `telegramBotToken` + `telegramChatId`), or `command` (with a
  `command` path / `NOTIFY_CMD` env var that receives the message as an argument).
- `patrol*`, `roam*`, `seek*`, `terrain*` - movement and terrain-sampling tuning.

The Discord bot (`music-bot.js`) reads its token and Spotify credentials from a
`.discord-env` file or environment variables, and `MAP_PUBLIC_URL` for the link
it puts in pin replies. The Discord bot is entirely optional.

## Repository contents

| File | Purpose |
| --- | --- |
| `relay-realm.js` | The bot: auth, Realm join, patrol/follow, chunk sampling, death detection, ingest POSTs. |
| `map-server.js` | HTTP server + the entire browser map UI (canvas, layers, search, tabs). |
| `terrain.js` | Persistent downsampled terrain grid store. |
| `blockcolors.js`, `subchunkblocks.js` | Block-to-color mapping for the top-down render. |
| `music-bot.js`, `discord-control.js`, `taunts.js` | Optional Discord bot (pins, music, death taunts). |
| `capture-chunkbase.js` | Headless-browser screenshot of Chunkbase's predicted structures for a seed. |
| `COMMAND_CHANNEL_FINDINGS.md` | Write-up of the command-channel dead end and other findings. |
| `PATCHES.md` | The bedrockx resiliency patches that stop one bad packet from crashing the bot. |
| `systemd/` | Example service units for a persistent deployment. |

## Credits

Built on [`bedrockx`](https://github.com/thejfkvis/BedrockX),
[`prismarine-auth`](https://github.com/PrismarineJS/prismarine-auth), and the
wider PrismarineJS ecosystem. Structure prediction images come from
[Chunkbase](https://www.chunkbase.com/).
