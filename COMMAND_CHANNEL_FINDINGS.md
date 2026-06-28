# Command channel — diagnostic findings + fix path

Status: **UNFIXED.** The bot cannot send `command_request` to the realm. Sending one
makes the realm reply with a `packet_violation_warning` and close the connection
~540ms later. This blocks all command-based control (teleport, gamemode, etc.).

## Exact symptom
On any command sent, the realm returns:
```
packet_violation_warning {
  violation_type: "malformed",
  severity: "terminating",
  packet_id: 77,            // 0x4D = command_request
  reason: "Command exceeds maximum size of 512 characters.\nreadNoHeader failed! packetId: 77"
}
```
Then the NetherNet reliable data channel closes (connectionState -> failed). Other
packets (player_auth_input, subchunk_request, etc.) work fine on the same connection.
The realm connection is **unencrypted** at the MC layer (NetherNet/WebRTC already
encrypts), so packets go through `sendDecryptedBatch` (compByte 0 = deflate).

## What was proven (why this is NOT a code-fixable format bug)
1. The serialized packet is **byte-perfect**. Captured the actual wire bytes
   (`[CMDWIRE]` log in connection.js): inflated framed packet =
   `39 4d 23 <35 cmd bytes> 00 <16B uuid> 00 00 <ver>`
   = length-prefix 57, packet id 77, command-string-length 0x23=35, correct command.
2. Simulated the full server read path offline (serialize -> frame -> deflate ->
   inflate -> parse): decodes to command length **35**, exactly right.
3. The failing field (`command`) is the **FIRST** field in the packet (confirmed
   against gophertunnel's raw `CommandRequest.Marshal`). Since it's first and
   byte-correct, NO change to any later field can affect how it's read.

Conclusion: the realm misreads a byte-correct packet. The difference is invisible
from the client side — almost certainly a packet-table / framing detail specific to
this realm's exact build that differs from every protocol spec available
(bedrockx bundled protocol AND minecraft-data 1.26.30 both tried).

## Authoritative format (gophertunnel master, the reference impl) — already tried, still fails
`CommandRequest.Marshal`:
```
io.String(CommandLine)          // command FIRST
CommandOriginData(io, Origin)
io.Bool(Internal)
io.String(Version)              // version is a STRING (not varint)
```
`CommandOriginData`:
```
String(commandOriginToString(Origin))  // origin "type" is a STRING; player -> "player"
UUID(UUID)
String(RequestID)
Int64(PlayerUniqueID)                   // ALWAYS present (int64 / li64), not conditional
```
This exact shape was tested (md-1.26.30 patch: version=string, origin type=string,
player_entity_id=li64, type value "player", real uuid). **Same >512 violation.**

## Variants tried (all failed identically)
- version field: varint(36), varint(66), string("36")
- origin.type: varint enum (0), string ("player")
- player_entity_id: omitted (conditional), int64(0), int64(botEntityId)
- uuid: all-zeros, real bot uuid (from player_list)
- batch/encryption: confirmed not a batch-mixing or async-cipher race (unencrypted path)

## The one real fix path: capture a real client's command bytes
The realm's true `command_request` layout can only be learned by reading what a real
Minecraft Bedrock client sends. Feasible approach (no realm MITM needed):
1. Stand up a local bedrockx **server** (src/server.js) on the box, same protocol
   version (1.26.30 / protocolVersion 1001).
2. Connect a real Bedrock client (phone/console) to it via Add Server -> box LAN/
   Tailscale IP + port. The client negotiates the same version it uses on the realm.
3. Run a command in chat; log the raw `command_request` bytes the client sends.
4. Diff those bytes against what the bot sends here; match the exact field
   layout/types/values in `relay-realm.js` sendCommand + `bedrockx/src/protocol/protocol.json`.

Then commands (and instant `/execute in nether run tp ...` to place the nether bot,
gamemode changes, etc.) would work.

## Debug instrumentation left in place (gated, harmless)
- `relay-realm.js`: `PKTLOG`/`BATCHLOG` env flags; `packet_violation_warning`,
  `update_abilities`, `set_player_game_type` handlers; GAMEMODE log on start_game.
- `bedrockx/src/connection.js`: `[CMDPKT]`/`[CMDWIRE]` logs gated on `global.__BATCHLOG`.
- `bedrockx/src/nethernet/src/client.js` + `.../connection.js`: `[RTCDIAG]` channel/state logs.
- `bedrockx/.../protocol.json.bak` is the original (current protocol.json reverted to it).
