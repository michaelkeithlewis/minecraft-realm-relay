# bedrockx resiliency patches

The relay depends on [`bedrockx`](https://github.com/thejfkvis/BedrockX) for the
NetherNet transport. Out of the box, bedrockx throws a hard error when it
receives a corrupt or truncated packet from the Realm. Because the relay treats
any uncaught error as fatal (so systemd can cleanly restart it), a single bad
packet would crash the whole bot and the supervisor would relaunch it. On a busy
Realm that produced a constant "the bot keeps leaving and rejoining" loop.

The Realm genuinely does send the occasional unparseable batch. These errors are
per-packet and transient, so the fix is to skip the bad packet and keep the
connection alive instead of tearing it down.

After `npm install`, apply these three small edits inside
`node_modules/bedrockx/`. The relay also has its own backstop (see below), so
even unpatched it will not fully crash-loop, but patching the source is cleaner.

## 1. `src/connection.js` - skip a corrupt batch instead of throwing

In `handle(buffer)`, wrap the decode/decompress path in a try/catch:

```js
handle(buffer) { // handle encapsulated
  try {
    if (!this.batchHeader || buffer[0] === this.batchHeader) { // wrapper
      if (this.encryptionEnabled) {
        this.decrypt(buffer.slice(1))
      } else {
        const packets = Framer.decode(this, buffer)
        for (let i = 0; i < packets.length; i++) this.readPacket(packets[i])
      }
    } else {
      throw Error('Bad packet header ' + buffer[0])
    }
  } catch (e) {
    console.log(new Date().toISOString(), '[PKTERR] dropping bad batch:', e.message)
  }
}
```

## 2. `src/nethernet/src/connection.js` - resync on segment desync instead of throwing

In `handleMessage(data)`, replace the two `throw` statements so a runt frame is
dropped and a segment desync resyncs:

```js
handleMessage(data) {
  data = ensureBuffer(data)

  // Non-fatal: a runt frame just gets dropped, the connection stays up.
  if (data.length < 2) { return }

  const segments = data[0]
  data = data.subarray(1)

  // Segment desync (dropped/reordered DataChannel message): discard the partial
  // buffer and resync on this frame instead of throwing.
  if (this.promisedSegments > 0 && this.promisedSegments - 1 !== segments) {
    this.buf = null
    this.promisedSegments = 0
  }

  this.promisedSegments = segments
  this.buf = this.buf ? Buffer.concat([this.buf, data]) : data

  if (this.promisedSegments > 0) return

  this.nethernet.emit('encapsulated', this.buf)
  this.buf = null
}
```

## 3. `src/client.js` - skip an unparseable packet instead of emitting `error`

In `readPacket(packet)`, the deserialize `catch` should log and return rather
than `this.emit('error', e)` (which the relay escalates to a restart):

```js
readPacket(packet) {
  try {
    var des = this.deserializer.parsePacketBuffer(packet)
  } catch (e) {
    console.log(new Date().toISOString(), '[PKTERR] deserialize failed (skipping):', e.message)
    return
  }
  // ...rest unchanged
}
```

## Relay-side backstop (already in `relay-realm.js`)

So you are not fully dependent on patching `node_modules`, the relay recognises
these known transient parse errors in its global handlers and rides through them,
while still restarting on genuinely fatal errors (auth/network failures, kicks):

```js
const RECOVERABLE = /unexpected end of file|invalid promised segments|bad packet header|deserialize|premature end/i
function fatalOrSkip(tag, e) {
  const msg = e?.message || String(e)
  if (RECOVERABLE.test(msg)) return // log + continue
  bail(tag + ': ' + msg)            // exit -> supervisor restarts
}
process.on('uncaughtException', (e) => fatalOrSkip('uncaughtException', e))
process.on('unhandledRejection', (e) => fatalOrSkip('unhandledRejection', e))
```
