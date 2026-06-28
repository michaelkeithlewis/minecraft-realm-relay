// Standalone live-map server. Owns the terrain store + player state and serves
// the public map page; the bot process feeds it over a private localhost ingest
// port. Decoupled so the public link stays up even while the bot reconnects.
const http = require('http')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { createStore } = require('./terrain')
const { PALETTE } = require('./blockcolors')

// JSON response, gzipped when the client accepts it (terrain payloads are large).
function sendJSON (req, res, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  const ae = req.headers['accept-encoding'] || ''
  const h = { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
  if (/\bgzip\b/.test(ae) && body.length > 1024) {
    zlib.gzip(body, (e, gz) => {
      if (e) { res.writeHead(200, h); res.end(body) } else { h['content-encoding'] = 'gzip'; res.writeHead(200, h); res.end(gz) }
    })
  } else { res.writeHead(200, h); res.end(body) }
}

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
function readSeed () { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8')).seed } catch (_) { return null } }
const MAP_PORT = CONFIG.mapPort || 3010
const INGEST_PORT = CONFIG.ingestPort || 3011
const STALE_MS = 300000
const log = (...a) => console.log(new Date().toISOString(), ...a)

// ---- per-dimension state. Each dimension (overworld + nether) has its own
// terrain store, the player positions its bot can see, and its own bot/follow/goto.
function makeDim (name, botLabel, storeOpts) {
  return {
    name,
    botLabel,
    terrain: createStore(storeOpts),
    playersRaw: [], // [{name,x,y,z,t}] from this dimension's bot
    botPos: null,   // {x,y,z}
    botGoto: null,  // {x,z[,y]} clicked target for this bot
    followTarget: null, // player this bot is following
    online: [],     // names on the realm (this bot's view)
    located: [],    // names this bot has a position for
    worldTime: null,
    worldTimeAt: 0
  }
}
const dims = {
  overworld: makeDim('overworld', 'mikeyclaude (bot)', { binFile: 'terrain.bin.gz', colFile: 'terrain.col.gz', sea: 63 }),
  nether: makeDim('nether', 'mikeysnetherbot (bot)', { binFile: 'terrain.nether.bin.gz', colFile: 'terrain.nether.col.gz', sea: -1000 })
}
// pick the dimension a request is for via ?dim=nether (default overworld)
function dimOf (url) {
  const u = url || ''
  const qi = u.indexOf('?')
  if (qi >= 0) { const q = new URLSearchParams(u.slice(qi + 1)); if (q.get('dim') === 'nether') return dims.nether }
  return dims.overworld
}
function currentTod (D) { if (!D || D.worldTime == null) return null; let t = (D.worldTime + (Date.now() - D.worldTimeAt) / 50) % 24000; if (t < 0) t += 24000; return Math.floor(t) }
function maprunOn () { try { return !!JSON.parse(fs.readFileSync(path.join(__dirname, 'maprun.json'), 'utf8')).on } catch (_) { return false } }

function trackedPlayers (D) {
  const now = Date.now()
  const out = []
  for (const p of D.playersRaw) {
    if (now - p.t > STALE_MS) continue
    out.push({ name: p.name, x: p.x, y: p.y, z: p.z, age: Math.round((now - p.t) / 1000) })
  }
  if (D.botPos && typeof D.botPos.x === 'number') out.push({ name: D.botLabel, x: D.botPos.x, y: D.botPos.y, z: D.botPos.z, bot: true })
  return out
}

if (CONFIG.terrain) {
  const half = CONFIG.terrainHalfSize || 1100
  const tcx = CONFIG.terrainCenterX != null ? CONFIG.terrainCenterX : (CONFIG.patrolCenterX || 0)
  const tcz = CONFIG.terrainCenterZ != null ? CONFIG.terrainCenterZ : (CONFIG.patrolCenterZ || 0)
  for (const k of Object.keys(dims)) {
    const D = dims[k]
    D.terrain.init(half, tcx, tcz)
    log('terrain[' + k + ']', (2 * half) + 'x' + (2 * half), 'centered', tcx + ',' + tcz, '| loaded', D.terrain.load(), 'cols')
  }
  setInterval(() => { for (const k of Object.keys(dims)) dims[k].terrain.save() }, CONFIG.terrainSaveMs || 120000)
  process.on('exit', () => { for (const k of Object.keys(dims)) dims[k].terrain.saveSync() })
  process.on('SIGTERM', () => { for (const k of Object.keys(dims)) dims[k].terrain.saveSync(); process.exit(0) })
}

const MAP_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>Realm Map</title>
<style>
html,body{margin:0;height:100%;background:#0a0c10;color:#cdd;font-family:ui-monospace,monospace;overflow:hidden;-webkit-user-select:none;user-select:none;-webkit-font-smoothing:antialiased}
#c{display:block;touch-action:none}
.ui{position:fixed;z-index:2;text-shadow:0 0 4px #000}
#hud{top:calc(8px + env(safe-area-inset-top)) ;left:12px;font-size:13px;color:#9fe;line-height:1.5;max-width:58vw;background:rgba(10,12,16,.62);padding:5px 8px;border-radius:8px}
.pn{cursor:pointer;text-decoration:underline;padding:1px 2px}
.pn.canfollow{color:#7CFC9A}
.pn:active{color:#fff}
#flw{color:#ffd86b}.stop{cursor:pointer;color:#ff8a8a;text-decoration:underline}
/* slider stays clear of the right-hand button column at any width (>=74px reserved on the right, matching margin on the left) */
#zoom{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(82px + env(safe-area-inset-bottom));z-index:3;width:min(68vw,calc(100vw - 168px),360px);height:26px;accent-color:#22d3ee}
/* scale key anchored bottom-left so it never collides with the right-side minimap/buttons */
#zlab{left:calc(12px + env(safe-area-inset-left));bottom:calc(112px + env(safe-area-inset-bottom));font-size:11px;color:#9fe;text-align:left;pointer-events:none;white-space:nowrap;background:rgba(10,12,16,.55);padding:3px 8px;border-radius:7px}
#sbar{display:inline-block;height:6px;border:2px solid #9fe;border-top:none;vertical-align:middle;margin-right:6px;transition:width .08s}
#coord{top:calc(8px + env(safe-area-inset-top));right:10px;font-size:12px;color:#ffd86b;background:rgba(10,12,16,.62);padding:4px 8px;border-radius:7px;pointer-events:none;white-space:nowrap;max-width:62vw;overflow:hidden;text-overflow:ellipsis}
#addmark{top:calc(48px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);font-size:12px;font-weight:600;color:#0a0c10;background:#ffcf4d;padding:6px 12px;border-radius:9px;cursor:pointer;display:none;box-shadow:0 2px 8px rgba(0,0,0,.45);transition:transform .12s cubic-bezier(.2,0,0,1)}
#dimtabs{position:fixed;top:calc(8px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:6;display:flex;background:rgba(14,17,22,.92);border-radius:11px;box-shadow:0 2px 12px rgba(0,0,0,.5),inset 0 0 0 1px rgba(255,255,255,.08);overflow:hidden}
#dimtabs div{padding:7px 18px;font-size:13px;font-weight:700;color:#9ab;cursor:pointer}
#dimtabs #tabOver.on{background:#ffcf4d;color:#1a1400}
#dimtabs #tabNeth.on{background:#ff6b6b;color:#1a0606}
body.nethermode{background:#140a08}
#addmark.on{display:block}
#addmark:active{transform:translateX(-50%) scale(.96)}
#sendbot{top:calc(80px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);font-size:12px;font-weight:600;color:#0a0c10;background:#22d3ee;padding:6px 12px;border-radius:9px;cursor:pointer;display:none;box-shadow:0 2px 8px rgba(0,0,0,.45);transition:transform .12s cubic-bezier(.2,0,0,1)}
#addmarkn{top:calc(112px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);font-size:12px;font-weight:600;color:#fff;background:#b15ad8;padding:6px 12px;border-radius:9px;cursor:pointer;display:none;box-shadow:0 2px 8px rgba(0,0,0,.45)}
#sendbot.on{display:block}
#sendbot:active{transform:translateX(-50%) scale(.96)}
#legend{left:12px;bottom:calc(12px + env(safe-area-inset-bottom));font-size:11px;color:#bcd;background:rgba(10,12,16,.6);padding:6px 8px;border-radius:8px;max-width:calc(100vw - 80px);line-height:1.7}
#legend b{display:inline-block;width:11px;height:11px;border-radius:2px;vertical-align:-1px;margin-right:5px}
#legend .tg{cursor:pointer;margin-left:9px;user-select:none;white-space:nowrap;font-weight:600}
#legend .tg .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:4px;vertical-align:-1px}
#legend .tg.off{opacity:.38;text-decoration:line-through}
/* bottom-right control stack: one size, layered shadows (no hard borders), scale-on-press */
#rc,#mmtog,#srch,#help{position:fixed;right:calc(12px + env(safe-area-inset-right));z-index:3;width:46px;height:46px;border-radius:13px;
 background:rgba(20,24,30,.82);color:#22d3ee;font-size:19px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;
 box-shadow:0 1px 2px rgba(0,0,0,.45),0 6px 16px rgba(0,0,0,.4),inset 0 0 0 1px rgba(34,211,238,.4);
 transition:transform .12s cubic-bezier(.2,0,0,1),background .12s cubic-bezier(.2,0,0,1);-webkit-tap-highlight-color:transparent}
#rc{bottom:calc(12px + env(safe-area-inset-bottom))}
#mmtog{bottom:calc(64px + env(safe-area-inset-bottom))}
#srch{bottom:calc(116px + env(safe-area-inset-bottom))}
#help{bottom:calc(168px + env(safe-area-inset-bottom));font-weight:700}
#rc:active,#mmtog:active,#srch:active,#help:active{transform:scale(.96);background:rgba(34,211,238,.24)}
#mmtog.on,#srch.on{background:rgba(34,211,238,.24);box-shadow:0 1px 2px rgba(0,0,0,.45),0 6px 16px rgba(0,0,0,.4),inset 0 0 0 1px rgba(34,211,238,.85)}
/* concentric radius: box 12 - 4 padding = 8 inner; image-outline on the canvas */
#mm{position:fixed;right:calc(12px + env(safe-area-inset-right));bottom:calc(220px + env(safe-area-inset-bottom));z-index:3;padding:4px;border-radius:12px;
 background:rgba(20,24,30,.86);box-shadow:0 1px 2px rgba(0,0,0,.45),0 8px 22px rgba(0,0,0,.5),inset 0 0 0 1px rgba(255,255,255,.06);display:none}
#mm.on{display:block}
#mmc{display:block;border-radius:8px;cursor:crosshair;outline:1px solid rgba(255,255,255,.1);outline-offset:-1px}
#spanel{position:fixed;top:calc(8px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:5;width:min(82vw,360px);background:rgba(14,17,22,.96);border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.6),inset 0 0 0 1px rgba(255,255,255,.08);padding:8px;display:none}
#spanel.on{display:block}
#searchq{width:100%;box-sizing:border-box;background:rgba(255,255,255,.08);border:none;border-radius:7px;color:#dfe;font:13px ui-monospace,monospace;padding:8px 10px;outline:none}
#searchres{margin-top:6px;max-height:52vh;overflow-y:auto}
#searchres div{padding:7px 9px;border-radius:6px;cursor:pointer;font:12px ui-monospace,monospace;color:#cde}
#searchres div:active{background:rgba(34,211,238,.22)}
#searchres .c{color:#8aa;font-size:11px;margin-top:1px}
/* phones: tighten text so panels stay compact (positions stay responsive via the rules above) */
@media (max-width:480px){
 #hud{font-size:12px;line-height:1.45;max-width:54vw;padding:4px 7px}
 #coord{font-size:11px;max-width:48vw;right:8px}
 #legend{font-size:10px;line-height:1.6}
 #zlab{font-size:10px}
}
@media (max-width:340px){
 #rc,#mmtog,#srch,#help{width:42px;height:42px;font-size:17px}
 #mmtog{bottom:calc(58px + env(safe-area-inset-bottom))}
 #srch{bottom:calc(104px + env(safe-area-inset-bottom))}
 #help{bottom:calc(150px + env(safe-area-inset-bottom))}
 #mm{bottom:calc(196px + env(safe-area-inset-bottom))}
}
#helppanel{position:fixed;inset:0;z-index:10;background:rgba(4,6,10,.62);display:none;align-items:center;justify-content:center;padding:14px;box-sizing:border-box}
#helppanel.on{display:flex}
#helpbox{background:rgba(16,20,26,.99);border-radius:14px;box-shadow:0 12px 44px rgba(0,0,0,.7),inset 0 0 0 1px rgba(255,255,255,.1);max-width:440px;width:100%;max-height:82vh;overflow-y:auto;padding:16px 18px;font-size:13px;line-height:1.5;color:#cdd;box-sizing:border-box}
#helpbox h2{margin:0 0 6px;font-size:16px;color:#9fe}
#helpbox b{color:#bfe8ff}
#helpbox .nw{background:rgba(34,211,238,.13);border-radius:8px;padding:8px 10px;margin:6px 0 10px;color:#dff}
#helpbox .row{margin:7px 0}
#helpclose{margin-top:14px;width:100%;background:#22d3ee;color:#08121a;border:none;border-radius:9px;padding:11px;font:600 14px ui-monospace,monospace;cursor:pointer}
#predovl{position:fixed;inset:0;z-index:20;background:rgba(2,4,8,.93);display:none;align-items:center;justify-content:center;flex-direction:column;padding:12px;box-sizing:border-box;cursor:pointer}
#predovl.on{display:flex}
#predovlimg{max-width:100%;max-height:86vh;border-radius:8px;box-shadow:0 8px 40px rgba(0,0,0,.8)}
#predovlx{margin-top:10px;color:#9ab;font:600 12px ui-monospace,monospace}
</style></head><body>
<div id="hud" class="ui">Realm Map</div>
<div id="dimtabs" class="ui"><div id="tabOver">Overworld</div><div id="tabNeth">Nether</div></div>
<div id="legend" class="ui"><b style="background:#2a64b4"></b>water <b style="background:#3a6c36;margin-left:8px"></b>land <b style="background:#787a9c;margin-left:8px"></b>highland <span id="lgPlayer" class="tg" title="Toggle players"><span class="dot" style="background:#ff5a5a"></span>player</span><span id="lgBot" class="tg" title="Toggle bot"><span class="dot" style="background:#22d3ee"></span>bot</span><span id="lgPoi" class="tg" title="Toggle points of interest"><span class="dot" style="background:#ffcf4d"></span>points</span><span id="lgDeath" class="tg" title="Toggle death markers"><span class="dot" style="background:#ff6b6b"></span>deaths</span><span id="lgPortals" class="tg" title="Show the other dimension's points projected through portal links (nether <-> overworld = /8)"><span class="dot" style="background:#b15ad8"></span>portal links</span></div>
<div id="rc" class="ui">&#9678;</div>
<div id="mmtog" class="ui" title="Toggle minimap">&#9638;</div>
<div id="srch" class="ui" title="Search points">&#8981;</div>
<div id="spanel"><input id="searchq" placeholder="search points or coords (-46, 1818)..."><div id="searchres"></div></div>
<div id="mm" class="ui"><canvas id="mmc"></canvas></div>
<div id="help" class="ui" title="Help">?</div>
<div id="helppanel"><div id="helpbox">
<h2>Realm Map</h2>
<div class="nw"><b>New - Nether planning:</b> a <b>Nether tab</b> for noting Nether finds, and the overworld shows <span style="color:#c98ae0">purple diamonds</span> where they portal-link (key: <span style="color:#c98ae0">portal links</span>). Switching tabs now keeps you on the <b>same place</b> (linked through the x8 portal scale). Drop a <b>+ Nether point</b> straight from the overworld, flip on <span style="color:#7fd9ff">nether coords</span> to read the overworld in Nether numbers, and death pins now auto-clear after 24h.</div>
<div class="row"><b>Predict structures from the seed</b> - this realm's seed is <span id="seedVal" style="color:#9fe">(loading)</span>. <a id="cbLink" href="https://www.chunkbase.com/apps/nether-fortress-finder" target="_blank" style="color:#7fd9ff;font-weight:600">Open the predicted structure map &#8599;</a> (Chunkbase, Bedrock - the trusted seed predictor). Read off theoretical fortress/bastion coords there, then mark the ones you want on the Nether tab so they portal-link onto the overworld. &nbsp;<a id="viewPred" style="color:#ffcf4d;font-weight:600;cursor:pointer">&#128247; View the captured prediction image</a></div>
<div class="row"><b>Search</b> - tap &#8981; or just start typing. Find points by name or coords like <b>-46, 1818</b>. <b>Enter</b> jumps to the top hit and pins it. Press <b>Enter again</b> to name and save that point. With nothing typed, <b>Enter</b> drops a marker at the center crosshair.</div>
<div class="row"><b>Mark a spot</b> - double-click / double-tap anywhere to name a point there.</div>
<div class="row"><b>Send the bot</b> - double-click a spot, then "send bot here" to map that area.</div>
<div class="row"><b>Follow someone</b> - tap their name in the top-left roster.</div>
<div class="row"><b>Minimap</b> &#9638; - toggle the overview; tap it to jump anywhere.</div>
<div class="row"><b>Recenter</b> &#9678; - snap to and follow the bot.</div>
<div class="row"><b>Move</b> - drag to pan, pinch / two-finger scroll to zoom, or the bottom slider.</div>
<div class="row"><b>Dots</b> = everyone's live location. <b>Gold pins</b> = saved points. <b>Red pins</b> = where someone died.</div>
<div class="row"><b>Key</b> (bottom-left) - tap <b>points</b> or <b>deaths</b> to hide/show that layer.</div>
<div class="row"><b>In Discord</b> - post a screenshot in <b>#map-photos</b> to auto-pin it. <b>/realm maprun on</b> for a wide sweep, <b>/play</b> for music.</div>
<button id="helpclose">Got it</button>
</div></div>
<div id="predovl"><img id="predovlimg" alt="predicted nether structures"><div id="predovlx">tap anywhere to close</div></div>
<div id="zlab" class="ui"><i id="sbar"></i><span id="stext"></span></div>
<div id="coord" class="ui">double-click map for coords</div>
<div id="addmark" class="ui">+ note at pin</div>
<div id="sendbot" class="ui">send bot here</div>
<div id="addmarkn" class="ui">+ Nether point here</div>
<input id="zoom" type="range" min="0" max="1000" value="350">
<canvas id="c"></canvas><script>
var cv=document.getElementById('c'),ctx=cv.getContext('2d'),hud=document.getElementById('hud');
var cw=0,ch=0,dpr=1;
function resize(){dpr=Math.min(window.devicePixelRatio||1,2);cw=window.innerWidth;ch=window.innerHeight;cv.width=Math.round(cw*dpr);cv.height=Math.round(ch*dpr);cv.style.width=cw+'px';cv.style.height=ch+'px';}
window.addEventListener('resize',resize);resize();
var players=[],online=[],located=[],followName=null,terr=null,off=null,tb=null,worldTod=null,mapRunOn=false;
function follow(n){fetch(wd(location.pathname.replace(/\\/+$/,'')+'/api/follow?name='+encodeURIComponent(n))).then(function(r){return r.json();}).then(function(j){followName=j.follow;updateHud();}).catch(function(){});}
function esc(s){return s.replace(/[^A-Za-z0-9_]/g,'');}
var view={cx:695,cz:-60,ppb:0.5,auto:false,fit:true}; // fit=one-time zoom-to-frame on first load; auto=keep tracking the bot (off by default; the recenter button turns it on)
// remember the last view across refreshes
var viewByDim={};try{viewByDim=JSON.parse(localStorage.getItem('realmviews'))||{};}catch(e){}
if(!viewByDim.overworld){try{var _old=JSON.parse(localStorage.getItem('realmview'));if(_old&&_old.ppb)viewByDim.overworld=_old;}catch(e){}} // migrate the old single-view key
function saveView(){viewByDim[dim]={cx:view.cx,cz:view.cz,ppb:view.ppb};try{localStorage.setItem('realmviews',JSON.stringify(viewByDim));}catch(e){}}
(function(){var _rv=viewByDim[dim];if(_rv&&_rv.ppb){view.cx=_rv.cx;view.cz=_rv.cz;view.ppb=_rv.ppb;view.auto=false;view.fit=false;}})(); // restore this dim's saved view on load
// zoom slider: log scale, left = whole area, right = mega zoom
var ZMIN=0.02,ZMAX=18,zL=Math.log;
function s2p(v){return Math.exp(zL(ZMIN)+(zL(ZMAX)-zL(ZMIN))*(v/1000));}
function p2s(p){return Math.max(0,Math.min(1000,(zL(p)-zL(ZMIN))/(zL(ZMAX)-zL(ZMIN))*1000));}
var API_P=location.pathname.replace(/\\/+$/,'')+'/api/players';
var API_T=location.pathname.replace(/\\/+$/,'')+'/api/terrain';
var API_M=location.pathname.replace(/\\/+$/,'')+'/api/markers';
var dim='overworld';try{dim=localStorage.getItem('mapdim')||'overworld';}catch(e){}
function wd(u){return u+(u.indexOf('?')>=0?'&':'?')+'dim='+dim;} // tag a request with the active dimension
var markers=[],searchQ='';
var poiOn=true,deathOn=true,playersOn=true,botOn=true;try{poiOn=localStorage.getItem('lgPoi')!=='0';deathOn=localStorage.getItem('lgDeath')!=='0';playersOn=localStorage.getItem('lgPlayer')!=='0';botOn=localStorage.getItem('lgBot')!=='0';}catch(e){}
var portalsOn=true;try{portalsOn=localStorage.getItem('lgPortals')!=='0';}catch(e){}
// live readout: overworld coords (yellow) + the portal-linked nether coords (red), both always shown
function fmtCoord(w){var ow,nx;if(dim==='overworld'){ow=w;nx={x:Math.round(w.x/8),z:Math.round(w.z/8)};}else{nx=w;ow={x:w.x*8,z:w.z*8};}return '<span style="color:#ffcf4d">OW '+ow.x+', '+ow.z+'</span>  <span style="color:#ff6b6b">N '+nx.x+', '+nx.z+'</span>';}
var projMarkers=[]; // the OTHER dimension's markers, projected via the portal link (nether<->overworld = /8)
function pollProjection(){var od=dim==='overworld'?'nether':'overworld';fetch(API_M+'?dim='+od).then(function(r){return r.json();}).then(function(d){projMarkers=(d&&d.markers)||[];}).catch(function(){});}
function pollMarkers(){fetch(wd(API_M)).then(function(r){return r.json();}).then(function(d){markers=(d&&d.markers)||[];}).catch(function(){});}
function colorFor(q,floor,span,sea){
 if(q===0)return null;
 var y=floor+(q-1)/254*span;
 if(dim==='nether'){
  // nether: netherrack maroon/red low -> warmer tan up high; lava-ish bright near the floor. no water.
  var e=Math.max(0,Math.min(1,(y-0)/128));
  var st=[[150,46,30],[120,34,26],[96,30,26],[132,52,34],[150,92,58],[126,98,86]];
  var f=e*(st.length-1),i=Math.floor(f);if(i>=st.length-1)i=st.length-2;var fr=f-i,a=st[i],b=st[i+1];
  return [Math.round(a[0]+(b[0]-a[0])*fr),Math.round(a[1]+(b[1]-a[1])*fr),Math.round(a[2]+(b[2]-a[2])*fr)];}
 if(y<=sea){var t=Math.max(0,Math.min(1,(y-floor)/(sea-floor)));
  return [Math.round(16+24*t),Math.round(38+72*t),Math.round(82+98*t)];}
 var e=(y-sea)/(150-sea);if(e<0)e=0;if(e>1)e=1;
 var st=[[58,108,54],[120,150,72],[150,120,68],[120,102,86],[150,150,156],[236,236,242]];
 var f=e*(st.length-1),i=Math.floor(f);if(i>=st.length-1)i=st.length-2;var fr=f-i,a=st[i],b=st[i+1];
 return [Math.round(a[0]+(b[0]-a[0])*fr),Math.round(a[1]+(b[1]-a[1])*fr),Math.round(a[2]+(b[2]-a[2])*fr)];}
function buildTerrain(t){
 var W=t.w,H=t.h,N=W*H,raw=atob(t.data),craw=t.cdata?atob(t.cdata):'',pal=t.palette||[];
 var ys=new Float32Array(N);
 for(var i=0;i<N;i++){var q=raw.charCodeAt(i);ys[i]=q?(t.floor+(q-1)/254*t.span):-1e9;}
 var px=new Uint8ClampedArray(N*4);
 var minx=1e9,minz=1e9,maxx=-1e9,maxz=-1e9,any=false;
 var Lx=-0.6,Ly=-0.6,Lz=1.0,Ll=Math.sqrt(Lx*Lx+Ly*Ly+Lz*Lz);Lx/=Ll;Ly/=Ll;Lz/=Ll;
 for(var gz=0;gz<H;gz++)for(var gx=0;gx<W;gx++){
  var idx=gz*W+gx,y=ys[idx],o=idx*4;
  if(y<-1e8){px[o+3]=0;continue;}
  var ci=craw?craw.charCodeAt(idx):0,c;
  if(dim!=='nether'&&ci>0&&pal[ci])c=[pal[ci][0],pal[ci][1],pal[ci][2]];
  else{c=colorFor(raw.charCodeAt(idx),t.floor,t.span,t.sea);if(!c){px[o+3]=0;continue;}}
  var hl=(gx>0&&ys[idx-1]>-1e8)?ys[idx-1]:y, hr=(gx<W-1&&ys[idx+1]>-1e8)?ys[idx+1]:y;
  var hu=(gz>0&&ys[idx-W]>-1e8)?ys[idx-W]:y, hd=(gz<H-1&&ys[idx+W]>-1e8)?ys[idx+W]:y;
  var dx=(hr-hl)*0.5,dz=(hd-hu)*0.5,nl=Math.sqrt(dx*dx+dz*dz+1);
  var illum=(-dx*Lx-dz*Ly+Lz)/nl;if(illum<0)illum=0;
  var sh=0.45+0.85*illum;if(sh>1.4)sh=1.4;
  px[o]=c[0]*sh;px[o+1]=c[1]*sh;px[o+2]=c[2]*sh;px[o+3]=255;
  if(gx<minx)minx=gx;if(gx>maxx)maxx=gx;if(gz<minz)minz=gz;if(gz>maxz)maxz=gz;any=true;}
 off=document.createElement('canvas');off.width=W;off.height=H;
 off.getContext('2d').putImageData(new ImageData(px,W,H),0,0);terr=t;
 tb=any?{x0:t.originX+minx*t.step,z0:t.originZ+minz*t.step,x1:t.originX+(maxx+1)*t.step,z1:t.originZ+(maxz+1)*t.step}:null;}
// Always load the WHOLE mapped area at full resolution and hold it; zoom/pan just
// scale that one image so the detail never changes. Refetch only when the map grows.
function pollT(){fetch(wd(API_T)).then(function(r){return r.json();}).then(function(t){if(t&&t.data&&t.dim===dim)buildTerrain(t);}).catch(function(){});}
var tTimer=null;function schedT(){if(tTimer)clearTimeout(tTimer);tTimer=setTimeout(pollT,200);}
function panFetch(){}
// Only re-fetch terrain when the cached image doesn't already cover the view at
// good-enough resolution (avoids reloading on every little pan/zoom).
function loadedCovers(){
 if(!terr||!terr.w)return false;
 var lx0=terr.originX,lz0=terr.originZ,lx1=terr.originX+terr.w*terr.step,lz1=terr.originZ+terr.h*terr.step;
 var hw=(cw/2)/view.ppb,hh=(ch/2)/view.ppb;
 var inside=(view.cx-hw)>=lx0&&(view.cx+hw)<=lx1&&(view.cz-hh)>=lz0&&(view.cz+hh)<=lz1;
 // sharp enough if: already max res, OR cells are <=~1.4 screen px, OR we already
 // fetched at ~this zoom (refetching wouldn't sharpen it — avoids a stuck reload loop)
 var fine=(terr.step===1)||(terr.step*view.ppb<=1.4)||(fetchedPpb>0&&Math.abs(Math.log(view.ppb/fetchedPpb))<0.16);
 return inside&&fine;
}
function maybeT(){}
var lastKnown=-1;
function pollP(){fetch(wd(API_P)).then(function(r){return r.json();}).then(function(d){players=(d&&d.players)||[];online=(d&&d.online)||[];located=(d&&d.located)||[];followName=(d&&d.follow)||null;
 worldTod=(d&&typeof d.time==='number')?d.time:worldTod;mapRunOn=!!(d&&d.maprun);
 if(d&&typeof d.known==='number'&&d.known!==lastKnown){lastKnown=d.known;schedT();} // map grew -> reload full-res terrain
 if(d&&d.seed){var sv=document.getElementById('seedVal');if(sv&&sv.textContent!==d.seed){sv.textContent=d.seed;var cb=document.getElementById('cbLink');if(cb)cb.href='https://www.chunkbase.com/apps/nether-fortress-finder#seed='+d.seed+'&platform=bedrock';}}
 updateHud();}).catch(function(){});}
function bounds(){
 var x0=1e9,z0=1e9,x1=-1e9,z1=-1e9,has=false;
 if(tb){x0=tb.x0;z0=tb.z0;x1=tb.x1;z1=tb.z1;has=true;}
 for(var i=0;i<players.length;i++){var p=players[i];if(p.x<x0)x0=p.x;if(p.x>x1)x1=p.x;if(p.z<z0)z0=p.z;if(p.z>z1)z1=p.z;has=true;}
 if(!has)return null;
 if(x1-x0<128){var mx=(x0+x1)/2;x0=mx-64;x1=mx+64;}
 if(z1-z0<128){var mz=(z0+z1)/2;z0=mz-64;z1=mz+64;}
 return {x0:x0,z0:z0,x1:x1,z1:z1};}
function S(wx,wz){return [cw/2+(wx-view.cx)*view.ppb,ch/2+(wz-view.cz)*view.ppb];}
// --- coordinate grid + frozen edge axes + scale key ---
function niceStep(){var s=[10,25,50,100,250,500,1000,2500,5000,10000,25000,50000];for(var i=0;i<s.length;i++)if(s[i]*view.ppb>=90)return s[i];return s[s.length-1];}
function fmtK(v){return Math.abs(v)>=1000?(Math.round(v/100)/10)+'k':''+v;}
function axisLabel(t,x,y){ctx.font='11px ui-monospace,monospace';var w=ctx.measureText(t).width;ctx.fillStyle='rgba(8,10,14,.72)';ctx.fillRect(x-2,y-11,w+4,14);ctx.fillStyle='#bfe8ff';ctx.fillText(t,x,y);}
function niceDist(px){var raw=px/view.ppb,pw=Math.pow(10,Math.floor(Math.log(raw)/Math.LN10)),c=[1,2,5,10],b=pw;for(var i=0;i<c.length;i++)if(c[i]*pw<=raw)b=c[i]*pw;return b;}
function zoomAt(sx,sy,f){var wx=view.cx+(sx-cw/2)/view.ppb,wz=view.cz+(sy-ch/2)/view.ppb;
 view.ppb=Math.max(0.03,Math.min(12,view.ppb*f));view.cx=wx-(sx-cw/2)/view.ppb;view.cz=wz-(sy-ch/2)/view.ppb;}
var _lbx=[]; // label boxes placed this frame, to skip overlapping labels when zoomed out
function placeLabel(x,y,w,h){for(var i=0;i<_lbx.length;i++){var b=_lbx[i];if(x<b.x+b.w&&x+w>b.x&&y<b.y+b.h&&y+h>b.y)return false;}_lbx.push({x:x,y:y,w:w,h:h});return true;}
function draw(){
 ctx.setTransform(dpr,0,0,dpr,0,0);
 ctx.fillStyle='#0a0c10';ctx.fillRect(0,0,cw,ch);
 if(view.fit){var b=bounds();if(b){view.cx=(b.x0+b.x1)/2;view.cz=(b.z0+b.z1)/2; // one-time: frame the whole explored area
   view.ppb=Math.min((cw-44)/(b.x1-b.x0),(ch-150)/(b.z1-b.z0));if(view.ppb>4)view.ppb=4;if(view.ppb<0.03)view.ppb=0.03;view.fit=false;}}
 else if(view.auto){var bt=null;for(var bi=0;bi<players.length;bi++)if(players[bi].bot)bt=players[bi]; // follow bot, keep current zoom
   if(bt){view.cx=bt.x;view.cz=bt.z;}else{var ab=bounds();if(ab){view.cx=(ab.x0+ab.x1)/2;view.cz=(ab.z0+ab.z1)/2;}}}
 if(off&&terr&&terr.w){var tl=S(terr.originX,terr.originZ);ctx.imageSmoothingEnabled=(terr.step*view.ppb<1);
  try{ctx.drawImage(off,0,0,terr.w,terr.h,tl[0],tl[1],terr.w*terr.step*view.ppb,terr.h*terr.step*view.ppb);}catch(e){}}
 var wx0=view.cx-(cw/2)/view.ppb,wx1=view.cx+(cw/2)/view.ppb,wz0=view.cz-(ch/2)/view.ppb,wz1=view.cz+(ch/2)/view.ppb;
 // adaptive grid with X labels frozen along the top edge, Z labels frozen along the left edge
 var step=niceStep();ctx.lineWidth=1;
 for(var gx=Math.ceil(wx0/step)*step;gx<=wx1;gx+=step){var sx=S(gx,0)[0];
  ctx.strokeStyle=(gx===0)?'rgba(120,200,255,.4)':'rgba(255,255,255,.06)';
  ctx.beginPath();ctx.moveTo(sx,0);ctx.lineTo(sx,ch);ctx.stroke();axisLabel(fmtK(gx),sx+3,13);}
 for(var gz=Math.ceil(wz0/step)*step;gz<=wz1;gz+=step){var sy=S(0,gz)[1];
  ctx.strokeStyle=(gz===0)?'rgba(120,200,255,.4)':'rgba(255,255,255,.06)';
  ctx.beginPath();ctx.moveTo(0,sy);ctx.lineTo(cw,sy);ctx.stroke();axisLabel(fmtK(gz),3,Math.max(13,Math.min(ch-4,sy-3)));}
 _lbx.length=0;var real=0;
 for(var j=0;j<players.length;j++){var pl=players[j],pt=S(pl.x,pl.z),col=pl.bot?'#22d3ee':'#ff5a5a';if(!pl.bot)real++;
  if(pl.bot?!botOn:!playersOn)continue; // dot layer toggled off in the key
  var rad=pl.bot?6:8;
  ctx.beginPath();ctx.arc(pt[0],pt[1],rad,0,7);ctx.fillStyle=col;ctx.shadowColor=col;ctx.shadowBlur=12;ctx.fill();ctx.shadowBlur=0;
  ctx.strokeStyle='rgba(0,0,0,.6)';ctx.lineWidth=2;ctx.stroke();
  ctx.font='600 14px ui-monospace,monospace';
  var lab=pl.bot?'bot':pl.name;if(!pl.bot)lab+=' '+(pl.age<5?'now':pl.age+'s');
  var lw=ctx.measureText(lab).width;
  if(pl.bot||placeLabel(pt[0]+rad+4,pt[1]-7,lw+4,18)){ctx.fillStyle='#fff';ctx.lineWidth=3;ctx.strokeStyle='rgba(0,0,0,.75)';ctx.strokeText(lab,pt[0]+rad+4,pt[1]+5);ctx.fillText(lab,pt[0]+rad+4,pt[1]+5);}}
 for(var mi=0;mi<markers.length;mi++){var mk=markers[mi],mp=S(mk.x,mk.z); // shared annotation pins + notes
  var dth=mk.type==='death';var match=searchQ&&(mk.note||'').toLowerCase().indexOf(searchQ)>=0;
  if((dth?!deathOn:!poiOn)&&!match)continue; // layer toggled off (still drawn when it matches an active search)
  if(match){ctx.strokeStyle='#22d3ee';ctx.lineWidth=2.5;ctx.beginPath();ctx.arc(mp[0],mp[1]-6,12,0,7);ctx.stroke();} // highlight search matches
  ctx.fillStyle=dth?'#ff6b6b':'#ffcf4d';ctx.strokeStyle='rgba(0,0,0,.7)';ctx.lineWidth=1.5;
  ctx.beginPath();ctx.moveTo(mp[0],mp[1]);ctx.lineTo(mp[0]-5,mp[1]-13);ctx.lineTo(mp[0]+5,mp[1]-13);ctx.closePath();ctx.fill();ctx.stroke();
  ctx.beginPath();ctx.arc(mp[0],mp[1],2.5,0,7);ctx.fill();
  var nt=mk.note.length>36?mk.note.slice(0,35)+String.fromCharCode(8230):mk.note;
  ctx.font='600 12px ui-monospace,monospace';var mw=ctx.measureText(nt).width;
  if(placeLabel(mp[0]+7,mp[1]-24,mw+8,16)){ctx.fillStyle='rgba(8,10,14,.8)';ctx.fillRect(mp[0]+7,mp[1]-24,mw+8,16);
   ctx.fillStyle=dth?'#ffc4c4':'#ffe08a';ctx.fillText(nt,mp[0]+11,mp[1]-12);}}
 // portal-link projection: the OTHER dimension's points, projected through the /8 nether<->overworld link
 if(portalsOn&&projMarkers.length){var pf=dim==='overworld'?8:0.125;var srcDim=dim==='overworld'?'nether':'overworld';
  for(var pj=0;pj<projMarkers.length;pj++){var pm=projMarkers[pj];if(pm.type==='death')continue;
   var pp2=S(pm.x*pf,pm.z*pf);
   ctx.fillStyle='#b15ad8';ctx.strokeStyle='rgba(0,0,0,.75)';ctx.lineWidth=1.5; // purple diamond = projected portal-link spot
   ctx.beginPath();ctx.moveTo(pp2[0],pp2[1]-6);ctx.lineTo(pp2[0]+6,pp2[1]);ctx.lineTo(pp2[0],pp2[1]+6);ctx.lineTo(pp2[0]-6,pp2[1]);ctx.closePath();ctx.fill();ctx.stroke();
   var pnt=(pm.note||'').length>28?(pm.note.slice(0,27)+String.fromCharCode(8230)):(pm.note||'');pnt=pnt+' ['+srcDim+']';
   ctx.font='600 11px ui-monospace,monospace';var pmw=ctx.measureText(pnt).width;
   if(placeLabel(pp2[0]+8,pp2[1]-21,pmw+8,15)){ctx.fillStyle='rgba(24,8,30,.82)';ctx.fillRect(pp2[0]+8,pp2[1]-21,pmw+8,15);
    ctx.fillStyle='#e0b3f0';ctx.fillText(pnt,pp2[0]+12,pp2[1]-10);}}}
 // faint center reticle: this is where Enter drops a marker ("cursor center")
 ctx.strokeStyle='rgba(255,255,255,.30)';ctx.lineWidth=1;ctx.beginPath();
 ctx.moveTo(cw/2-7,ch/2);ctx.lineTo(cw/2+7,ch/2);ctx.moveTo(cw/2,ch/2-7);ctx.lineTo(cw/2,ch/2+7);ctx.stroke();
 if(typeof pin!=='undefined'&&pin){var pp=S(pin.x,pin.z);ctx.strokeStyle='#ffd86b';ctx.lineWidth=2;
  ctx.beginPath();ctx.moveTo(pp[0]-10,pp[1]);ctx.lineTo(pp[0]+10,pp[1]);ctx.moveTo(pp[0],pp[1]-10);ctx.lineTo(pp[0],pp[1]+10);ctx.stroke();
  ctx.beginPath();ctx.arc(pp[0],pp[1],5,0,7);ctx.stroke();
  ctx.fillStyle='#ffd86b';ctx.font='600 13px ui-monospace,monospace';ctx.lineWidth=3;ctx.strokeStyle='rgba(0,0,0,.75)';
  var lf=dim==='overworld'?0.125:8,ld=dim==='overworld'?'nether':'OW';
  var pl2=pin.x+', '+pin.z+'   ('+ld+' '+Math.round(pin.x*lf)+', '+Math.round(pin.z*lf)+')';
  ctx.strokeText(pl2,pp[0]+13,pp[1]-7);ctx.fillText(pl2,pp[0]+13,pp[1]-7);}
}
function escapeHtml(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function updateHud(){
 var dot=' '+String.fromCharCode(183)+' ';
 var real=0;for(var i=0;i<players.length;i++)if(!players[i].bot)real++;
 var clk='';if(worldTod!=null){var tm=((worldTod/1000+6)%24)*60,hh=Math.floor(tm/60),mm=Math.floor(tm%60);clk=dot+(worldTod<12000?String.fromCharCode(9728):String.fromCharCode(9789))+' '+(hh<10?'0':'')+hh+':'+(mm<10?'0':'')+mm;}
 var swp=dot+'<span class="swp" style="cursor:pointer;text-decoration:underline;color:'+(mapRunOn?'#7CFC9A':'#9ab')+'">sweep '+(mapRunOn?'ON':'off')+'</span>';
 var l1='Realm Map'+dot+real+' on map'+dot+(terr?terr.known.toLocaleString():0)+' blocks'+clk+swp;
 var l2;
 if(online.length){l2='Online ('+online.length+'): '+online.map(function(n,i){var can=located.indexOf(n.toLowerCase())>=0;return '<span class="pn'+(can?' canfollow':'')+'" data-i="'+i+'">'+escapeHtml(n)+'</span>';}).join(', ');}
 else l2='No players online';
 if(followName){l2+='<br><span id="flw">following '+escapeHtml(followName)+'</span> <span class="stop">[stop]</span>';}
 hud.innerHTML=l1+'<br>'+l2;}
hud.addEventListener('click',function(e){var t=e.target;if(t.classList.contains('pn')){var i=+t.getAttribute('data-i');if(online[i])follow(online[i]);}else if(t.classList.contains('stop'))follow('off');else if(t.classList.contains('swp')){var nv=mapRunOn?0:1;fetch(location.pathname.replace(/\\/+$/,'')+'/api/maprun?on='+nv).then(function(r){return r.json();}).then(function(j){mapRunOn=!!j.on;updateHud();}).catch(function(){});}});
var ptrs={},pinch=null;
cv.addEventListener('pointerdown',function(e){cv.setPointerCapture(e.pointerId);ptrs[e.pointerId]={x:e.clientX,y:e.clientY};view.auto=false;pinch=null;});
cv.addEventListener('pointermove',function(e){if(!ptrs[e.pointerId])return;var ids=Object.keys(ptrs);
 if(ids.length>=2){ptrs[e.pointerId]={x:e.clientX,y:e.clientY};var p=ptrs[ids[0]],q=ptrs[ids[1]],d=Math.hypot(p.x-q.x,p.y-q.y);
  if(pinch)zoomAt((p.x+q.x)/2,(p.y+q.y)/2,d/pinch);pinch=d;}
 else{var o=ptrs[e.pointerId];view.cx-=(e.clientX-o.x)/view.ppb;view.cz-=(e.clientY-o.y)/view.ppb;ptrs[e.pointerId]={x:e.clientX,y:e.clientY};panFetch();}});
function pup(e){delete ptrs[e.pointerId];pinch=null;maybeT();saveView();}
cv.addEventListener('pointerup',pup);cv.addEventListener('pointercancel',pup);
cv.addEventListener('wheel',function(e){e.preventDefault();view.auto=false;
 if(e.ctrlKey){zoomAt(e.clientX,e.clientY,Math.pow(0.99,e.deltaY));} // trackpad pinch / ctrl+scroll -> zoom
 else{view.cx+=e.deltaX/view.ppb;view.cz+=e.deltaY/view.ppb;} // two-finger scroll -> pan the map
 maybeT();saveView();},{passive:false});
document.getElementById('rc').addEventListener('click',function(){view.auto=true;view.fit=false;schedT();}); // center+follow bot at current zoom (no rescale)
// ---- minimap: toggleable overview (bottom-right), click to jump the main view ----
var mm=document.getElementById('mm'),mmc=document.getElementById('mmc'),mmx=mmc.getContext('2d'),mmShown=false;
document.getElementById('mmtog').addEventListener('click',function(){mmShown=!mmShown;mm.classList.toggle('on',mmShown);this.classList.toggle('on',mmShown);});
function drawMini(){
 if(!mmShown||!off||!terr||!terr.w)return;
 var MAX=Math.min(170,Math.round(Math.min(window.innerWidth,window.innerHeight)*0.42)),sc=Math.min(MAX/terr.w,MAX/terr.h),W=Math.max(48,Math.round(terr.w*sc)),H=Math.max(48,Math.round(terr.h*sc));
 if(mmc.width!==W||mmc.height!==H){mmc.width=W;mmc.height=H;}
 mmx.imageSmoothingEnabled=true;mmx.clearRect(0,0,W,H);
 try{mmx.drawImage(off,0,0,terr.w,terr.h,0,0,W,H);}catch(e){}
 var tw=terr.w*terr.step,th=terr.h*terr.step;
 var mX=function(wx){return (wx-terr.originX)/tw*W;},mY=function(wz){return (wz-terr.originZ)/th*H;};
 var vx0=view.cx-(cw/2)/view.ppb,vz0=view.cz-(ch/2)/view.ppb,vx1=view.cx+(cw/2)/view.ppb,vz1=view.cz+(ch/2)/view.ppb;
 mmx.strokeStyle='#fff';mmx.lineWidth=1;mmx.strokeRect(mX(vx0),mY(vz0),Math.max(3,mX(vx1)-mX(vx0)),Math.max(3,mY(vz1)-mY(vz0)));
 for(var i=0;i<players.length;i++){var pl=players[i];if(pl.bot?!botOn:!playersOn)continue;mmx.fillStyle=pl.bot?'#22d3ee':'#ff5a5a';mmx.beginPath();mmx.arc(mX(pl.x),mY(pl.z),pl.bot?3:2.5,0,7);mmx.fill();}
 for(var mj=0;mj<markers.length;mj++){var mk2=markers[mj];var d2=mk2.type==='death';if(d2?!deathOn:!poiOn)continue;mmx.fillStyle=d2?'#ff6b6b':'#ffcf4d';mmx.fillRect(mX(mk2.x)-1.5,mY(mk2.z)-1.5,3,3);}
}
mmc.addEventListener('click',function(e){
 if(!terr||!terr.w)return;var r=mmc.getBoundingClientRect();var tw=terr.w*terr.step,th=terr.h*terr.step;
 view.cx=terr.originX+(e.clientX-r.left)/mmc.width*tw;view.cz=terr.originZ+(e.clientY-r.top)/mmc.height*th;
 view.auto=false;view.fit=false;saveView();schedT();
});
// double-click / double-tap to pin a spot and read its world coords
var coordEl=document.getElementById('coord'),pin=null,lastTap=0,ltx=0,lty=0;
function W2(sx,sy){return {x:Math.round(view.cx+(sx-cw/2)/view.ppb),z:Math.round(view.cz+(sy-ch/2)/view.ppb)};}
function setPin(sx,sy){pin=W2(sx,sy);var sb=document.getElementById('sendbot');if(sb)sb.classList.add('on');
 var an=document.getElementById('addmarkn');if(an)an.classList.toggle('on',dim==='overworld'); // tag a nether place from the overworld
 var note=prompt('Name this point at X '+pin.x+', Z '+pin.z+'  (cancel to just pin it):');
 if(note&&note.trim()){fetch(location.pathname.replace(/\\/+$/,'')+'/api/mark',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:pin.x,z:pin.z,note:note.trim(),by:'map',dim:dim})}).then(function(r){return r.json();}).then(function(){pollMarkers();}).catch(function(){});coordEl.textContent='added: '+note.trim()+'  ('+pin.x+', '+pin.z+')';}
 else{coordEl.textContent='pinned  X '+pin.x+'   Z '+pin.z;}}
cv.addEventListener('dblclick',function(e){e.preventDefault();setPin(e.clientX,e.clientY);});
cv.addEventListener('mousemove',function(e){if(Object.keys(ptrs).length)return;var w=W2(e.clientX,e.clientY);coordEl.innerHTML=fmtCoord(w)+(pin?'  (pin '+pin.x+','+pin.z+')':'');});
cv.addEventListener('pointerdown',function(e){var t=Date.now();if(t-lastTap<330&&Math.abs(e.clientX-ltx)<26&&Math.abs(e.clientY-lty)<26)setPin(e.clientX,e.clientY);lastTap=t;ltx=e.clientX;lty=e.clientY;});
var zEl=document.getElementById('zoom'),zlab=document.getElementById('zlab'),sbar=document.getElementById('sbar'),stext=document.getElementById('stext');
zEl.addEventListener('input',function(){view.auto=false;view.ppb=Math.max(ZMIN,Math.min(ZMAX,s2p(+zEl.value)));saveView();maybeT();});
function syncZoom(){if(document.activeElement!==zEl)zEl.value=Math.round(p2s(view.ppb));
 var u=niceDist(90);sbar.style.width=Math.round(u*view.ppb)+'px';stext.textContent=fmtK(u)+' blocks';}
setInterval(syncZoom,200);
setInterval(pollP,1000);setInterval(draw,1000/30);setInterval(pollT,30000);setInterval(drawMini,150);setInterval(pollMarkers,5000);pollMarkers();setInterval(pollProjection,5000);pollProjection();
document.getElementById('addmark').addEventListener('click',function(){if(!pin)return;var note=prompt('Note for X '+pin.x+', Z '+pin.z+':');if(note&&note.trim()){fetch(location.pathname.replace(/\\/+$/,'')+'/api/mark',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:pin.x,z:pin.z,note:note.trim(),by:'map',dim:dim})}).then(function(r){return r.json();}).then(function(){pollMarkers();}).catch(function(){});this.classList.remove('on');}});
document.getElementById('addmarkn').addEventListener('click',function(){if(!pin)return;var nx=Math.round(pin.x/8),nz=Math.round(pin.z/8);var note=prompt('Name this NETHER point (links to overworld '+pin.x+', '+pin.z+')  -> nether '+nx+', '+nz+':');if(note&&note.trim()){fetch(location.pathname.replace(/\\/+$/,'')+'/api/mark',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:nx,z:nz,note:note.trim(),by:'map',dim:'nether'})}).then(function(r){return r.json();}).then(function(){pollProjection();}).catch(function(){});coordEl.textContent='nether point added at '+nx+', '+nz;this.classList.remove('on');}});
document.getElementById('sendbot').addEventListener('click',function(){if(!pin)return;fetch(wd(location.pathname.replace(/\\/+$/,'')+'/api/goto?x='+pin.x+'&z='+pin.z)).then(function(r){return r.json();}).catch(function(){});this.classList.remove('on');var ab=document.getElementById('addmark');if(ab)ab.classList.remove('on');coordEl.textContent='bot heading to '+pin.x+', '+pin.z;});
// ---- search points: filter markers + jump to one ----
var srchTog=document.getElementById('srch'),spanel=document.getElementById('spanel'),searchq=document.getElementById('searchq'),searchres=document.getElementById('searchres');
srchTog.addEventListener('click',function(){var on=!spanel.classList.contains('on');spanel.classList.toggle('on',on);srchTog.classList.toggle('on',on);if(on){renderSearch();searchq.focus();}else{searchQ='';}});
function renderSearch(){var q=(searchq.value||'').trim();searchQ=q.toLowerCase();var html='';
 var nums=q.match(/-?\\d+/g); // type coords like "-46, 1818" (or x y z) -> jump there
 if(nums&&(nums.length===2||nums.length===3)&&/^[-\\d ,]+$/.test(q)){var cx=+nums[0],cz=+nums[nums.length-1];html+='<div data-x="'+cx+'" data-z="'+cz+'">Go to coordinates<div class="c">X '+cx+',  Z '+cz+'</div></div>';}
 var ql=searchQ,list=markers.filter(function(m){return !ql||(m.note||'').toLowerCase().indexOf(ql)>=0;}).sort(function(a,b){return b.id-a.id;});
 html+=list.slice(0,40).map(function(m){return '<div data-x="'+m.x+'" data-z="'+m.z+'">'+escapeHtml(m.note||'(no note)')+'<div class="c">'+m.x+', '+m.z+(m.by?'  -  '+escapeHtml(m.by):'')+'</div></div>';}).join('');
 searchres.innerHTML=html||'<div class="c">no matching points</div>';}
searchq.addEventListener('input',renderSearch);
function gotoBot(x,z){fetch(wd(location.pathname.replace(/\\/+$/,'')+'/api/goto?x='+x+'&z='+z)).then(function(r){return r.json();}).catch(function(){});coordEl.textContent='bot heading to '+x+', '+z;}
function markAtBot(){var b=null;for(var i=0;i<players.length;i++)if(players[i].bot)b=players[i];if(!b){coordEl.textContent='bot location unknown';return;}var bx=Math.round(b.x),bz=Math.round(b.z);var note=prompt('Note for marker at bot ('+bx+', '+bz+'):');if(note&&note.trim()){fetch(location.pathname.replace(/\\/+$/,'')+'/api/mark',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:bx,z:bz,note:note.trim(),by:'map',dim:dim})}).then(function(r){return r.json();}).then(function(){pollMarkers();}).catch(function(){});}}
// Enter places a marker at the screen center (the reticle), not the bot. If a pin
// is already dropped (e.g. after typing coords + Enter), it saves THAT point.
function markAtCenter(){var px,pz;if(pin){px=pin.x;pz=pin.z;}else{px=Math.round(view.cx);pz=Math.round(view.cz);pin={x:px,z:pz};var sb=document.getElementById('sendbot');if(sb)sb.classList.add('on');var an=document.getElementById('addmarkn');if(an)an.classList.toggle('on',dim==='overworld');}
 var note=prompt('Name this point at X '+px+', Z '+pz+'  (cancel to just pin it):');
 if(note&&note.trim()){fetch(location.pathname.replace(/\\/+$/,'')+'/api/mark',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:px,z:pz,note:note.trim(),by:'map',dim:dim})}).then(function(r){return r.json();}).then(function(){pollMarkers();}).catch(function(){});coordEl.textContent='added: '+note.trim()+'  ('+px+', '+pz+')';}
 else{coordEl.textContent='pinned  X '+px+'   Z '+pz;}}
searchq.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();if((searchq.value||'').trim()===''){spanel.classList.remove('on');srchTog.classList.remove('on');markAtCenter();return;}var first=searchres.querySelector('div[data-x]');if(first){first.click();}}}); // 1st Enter: go to + pin the coords; 2nd Enter (panel now closed) saves them
// start typing anywhere -> open search and capture the keystrokes
document.addEventListener('keydown',function(e){
 if(e.metaKey||e.ctrlKey||e.altKey)return;var tag=(document.activeElement&&document.activeElement.tagName)||'';if(tag==='INPUT'||tag==='TEXTAREA')return;
 if(e.key&&e.key.length===1&&e.key!==' '){if(!spanel.classList.contains('on')){spanel.classList.add('on');srchTog.classList.add('on');searchq.value='';}searchq.focus();searchq.value+=e.key;e.preventDefault();renderSearch();}
 else if(e.key==='Enter'&&!spanel.classList.contains('on')){markAtCenter();}
 else if(e.key==='Escape'&&spanel.classList.contains('on')){spanel.classList.remove('on');srchTog.classList.remove('on');searchQ='';}
});
searchres.addEventListener('click',function(e){var d=e.target.closest&&e.target.closest('div[data-x]');if(!d)return;var mx=+d.getAttribute('data-x'),mz=+d.getAttribute('data-z');view.cx=mx;view.cz=mz;view.auto=false;view.fit=false;if(view.ppb<0.5)view.ppb=1;pin={x:mx,z:mz};saveView();schedT();spanel.classList.remove('on');srchTog.classList.remove('on');searchQ='';coordEl.textContent='X '+mx+'   Z '+mz;});
// legend layer toggles: hide/show points-of-interest and death pins on the map (search still finds either)
var lgPoi=document.getElementById('lgPoi'),lgDeath=document.getElementById('lgDeath'),lgPlayer=document.getElementById('lgPlayer'),lgBot=document.getElementById('lgBot'),lgPortals=document.getElementById('lgPortals');
function syncLegend(){lgPoi.classList.toggle('off',!poiOn);lgDeath.classList.toggle('off',!deathOn);lgPlayer.classList.toggle('off',!playersOn);lgBot.classList.toggle('off',!botOn);lgPortals.classList.toggle('off',!portalsOn);}
function lgToggle(el,key,get,set){el.addEventListener('click',function(){set(!get());try{localStorage.setItem(key,get()?'1':'0');}catch(e){}syncLegend();draw();});}
lgToggle(lgPoi,'lgPoi',function(){return poiOn;},function(v){poiOn=v;});
lgToggle(lgDeath,'lgDeath',function(){return deathOn;},function(v){deathOn=v;});
lgToggle(lgPlayer,'lgPlayer',function(){return playersOn;},function(v){playersOn=v;});
lgToggle(lgBot,'lgBot',function(){return botOn;},function(v){botOn=v;});
lgToggle(lgPortals,'lgPortals',function(){return portalsOn;},function(v){portalsOn=v;});
syncLegend();
// help / what's-new popup: auto-shows for new visitors and when MAP_VERSION bumps
var MAP_VERSION='2026.06.26-nofollow';
var helpPanel=document.getElementById('helppanel');
document.getElementById('help').addEventListener('click',function(){helpPanel.classList.add('on');});
// predicted-structures image overlay
var predovl=document.getElementById('predovl'),predovlimg=document.getElementById('predovlimg'),viewPred=document.getElementById('viewPred');
if(viewPred)viewPred.addEventListener('click',function(){predovlimg.src=location.pathname.replace(/\\/+$/,'')+'/api/predicted?t='+Date.now();predovl.classList.add('on');});
if(predovl)predovl.addEventListener('click',function(){predovl.classList.remove('on');});
function hideHelp(){helpPanel.classList.remove('on');try{localStorage.setItem('mapver',MAP_VERSION);}catch(e){}}
document.getElementById('helpclose').addEventListener('click',hideHelp);
helpPanel.addEventListener('click',function(e){if(e.target===helpPanel)hideHelp();});
try{if(localStorage.getItem('mapver')!==MAP_VERSION)helpPanel.classList.add('on');}catch(e){}
// ---- dimension tabs: Overworld / Nether each have their own separate map
var tabOver=document.getElementById('tabOver'),tabNeth=document.getElementById('tabNeth');
function syncTabs(){var nt=dim==='nether';tabOver.classList.toggle('on',!nt);tabNeth.classList.toggle('on',nt);document.body.classList.toggle('nethermode',nt);}
function setDim(d){if(d===dim)return;
 dim=d;try{localStorage.setItem('mapdim',d);}catch(e){}
 terr=null;off=null;tb=null;markers=[];projMarkers=[];players=[];online=[];located=[];followName=null;
 // link the view through the portal scale: overworld<->nether coords differ by 8x, so re-centre and
 // re-zoom so you keep looking at the SAME physical place when you switch tabs.
 var factor=(d==='nether')?0.125:8;view.cx*=factor;view.cz*=factor;view.ppb/=factor;view.auto=false;view.fit=false;
 syncTabs();if(typeof syncLegend==='function')syncLegend();pollP();pollT();pollMarkers();pollProjection();draw();}
tabOver.addEventListener('click',function(){setDim('overworld');});
tabNeth.addEventListener('click',function(){setDim('nether');});
syncTabs();
pollP();pollT();pollMarkers();draw();
</script></body></html>`

// ---- map markers (shared annotations: "Ean found a portal at ...") ----
const MARKERS_FILE = path.join(__dirname, 'markers.json')
function readMarkers () { try { return JSON.parse(fs.readFileSync(MARKERS_FILE, 'utf8')) } catch (_) { return [] } }
function writeMarkers (m) { try { fs.writeFileSync(MARKERS_FILE, JSON.stringify(m)) } catch (_) {} }
function addMarker (x, z, note, by, y, type, dim) {
  dim = dim || 'overworld'
  let m = readMarkers()
  if (type === 'death' && by) m = m.filter((k) => !(k.type === 'death' && k.by === by && (k.dim || 'overworld') === dim)) // keep only the latest death per player per dimension
  const id = m.reduce((a, b) => Math.max(a, b.id || 0), 0) + 1
  m.push({ id, x: Math.round(x), z: Math.round(z), y: (y == null ? null : Math.round(y)), note: String(note || '').slice(0, 140), by: by || null, t: Date.now(), type: type || null, dim })
  writeMarkers(m); return id
}
function pruneDeaths () { const m = readMarkers(); const keep = m.filter((x) => !(x.type === 'death' && Date.now() - (x.t || 0) > 86400000)); if (keep.length !== m.length) writeMarkers(keep) }
setInterval(pruneDeaths, 3600000); pruneDeaths() // drop death pins older than 24h, hourly

// ---- public map server (served to the world via Tailscale funnel) ----
const pub = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/api/players')) {
    const D = dimOf(req.url)
    sendJSON(req, res, { players: trackedPlayers(D), online: D.online, located: D.located, follow: D.followTarget, known: D.terrain.knownCount(), time: currentTod(D), maprun: maprunOn(), dim: D.name, seed: readSeed() })
  } else if (req.url && req.url.startsWith('/api/follow')) {
    const D = dimOf(req.url)
    const q = new URLSearchParams((req.url.split('?')[1] || ''))
    const n = (q.get('name') || '').trim()
    D.followTarget = (n && n.toLowerCase() !== 'off') ? n : null
    if (D.followTarget) D.botGoto = null // following a player overrides a manual go-here
    log('follow[' + D.name + '] ->', D.followTarget || '(off)')
    sendJSON(req, res, { ok: true, follow: D.followTarget })
  } else if (req.url && req.url.startsWith('/api/goto')) {
    const D = dimOf(req.url)
    const q = new URLSearchParams((req.url.split('?')[1] || ''))
    if (q.get('clear')) D.botGoto = null
    else { const x = +q.get('x'), z = +q.get('z'), y = q.get('y') != null ? +q.get('y') : null; if (Number.isFinite(x) && Number.isFinite(z)) { D.botGoto = { x: Math.round(x), z: Math.round(z) }; if (Number.isFinite(y)) D.botGoto.y = Math.round(y); D.followTarget = null } }
    log('goto[' + D.name + '] ->', D.botGoto ? D.botGoto.x + ',' + D.botGoto.z : '(cleared)')
    sendJSON(req, res, { ok: true, goto: D.botGoto })
  } else if (req.url && req.url.startsWith('/api/maprun')) {
    const q = new URLSearchParams((req.url.split('?')[1] || ''))
    const on = q.get('on') === '1' || q.get('on') === 'true'
    try { fs.writeFileSync(path.join(__dirname, 'maprun.json'), JSON.stringify({ on })) } catch (_) {}
    if (on) { dims.overworld.botGoto = null; dims.overworld.followTarget = null } // wide run takes over from follow/goto
    log('maprun ->', on)
    sendJSON(req, res, { ok: true, on })
  } else if (req.url && req.url.startsWith('/api/terrain')) {
    const D = dimOf(req.url)
    const opts = { maxCells: CONFIG.terrainMaxCells || 1000000 }
    const qi = req.url.indexOf('?')
    if (qi >= 0) {
      const q = new URLSearchParams(req.url.slice(qi + 1))
      if (q.has('x0')) { opts.x0 = +q.get('x0'); opts.x1 = +q.get('x1'); opts.z0 = +q.get('z0'); opts.z1 = +q.get('z1') }
    }
    const t = D.terrain.downsampled(opts)
    t.palette = PALETTE
    t.dim = D.name
    sendJSON(req, res, t)
  } else if (req.url && req.url.indexOf('/api/predicted') >= 0) {
    try { const img = fs.readFileSync(path.join(__dirname, 'predicted-nether.png')); res.writeHead(200, { 'content-type': 'image/png', 'access-control-allow-origin': '*', 'cache-control': 'no-cache' }); res.end(img) } catch (_) { res.writeHead(404); res.end('no predicted image yet') }
  } else if (req.url && req.url.startsWith('/api/markers')) {
    const D = dimOf(req.url)
    sendJSON(req, res, { markers: readMarkers().filter((m) => (m.dim || 'overworld') === D.name).filter((m) => !(m.type === 'death' && Date.now() - (m.t || 0) > 86400000)) }) // death pins expire after 24h
  } else if (req.url && req.url.split('?')[0].endsWith('/api/mark') && req.method === 'POST') {
    readBody(req, (b) => {
      let ok = false, id = null
      try { const j = JSON.parse((b || '').toString()); if (j && typeof j.x === 'number' && typeof j.z === 'number' && j.note) { id = addMarker(j.x, j.z, j.note, j.by, j.y, j.type, j.dim); log('marker', id, '[' + (j.dim || 'overworld') + '] added at', j.x, j.z, '-', j.note) } ok = id != null } catch (_) {}
      sendJSON(req, res, { ok, id })
    })
  } else if (req.url && req.url.split('?')[0].endsWith('/api/unmark')) {
    const q = new URLSearchParams((req.url.split('?')[1] || ''))
    const id = +q.get('id')
    writeMarkers(readMarkers().filter((x) => x.id !== id))
    sendJSON(req, res, { ok: true })
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache, no-store, must-revalidate' })
    res.end(MAP_HTML)
  }
})
pub.on('error', (e) => log('public server error:', e.message))
pub.listen(MAP_PORT, '0.0.0.0', () => log('map server (public) on http://0.0.0.0:' + MAP_PORT))

// ---- private ingest server (localhost only; the bot feeds it) ----
function readBody (req, cb) {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => cb(Buffer.concat(chunks)))
  req.on('error', () => cb(null))
}
const ing = http.createServer((req, res) => {
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
  if (req.url && req.url.split('?')[0] === '/ingest/state') {
    const D = dimOf(req.url)
    readBody(req, (b) => {
      try { const j = JSON.parse(b.toString()); D.playersRaw = j.players || []; D.botPos = j.bot || D.botPos; if (j.online) D.online = j.online; if (j.located) D.located = j.located; if (j.time != null) { D.worldTime = j.time; D.worldTimeAt = j.timeAt || Date.now() } } catch (_) {}
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ follow: D.followTarget, goto: D.botGoto }))
    })
  } else if (req.url && req.url.split('?')[0] === '/ingest/terrain') {
    const D = dimOf(req.url)
    readBody(req, (b) => {
      if (b) for (let o = 0; o + 776 <= b.length; o += 776) {
        const cx = b.readInt32LE(o), cz = b.readInt32LE(o + 4)
        const cb = o + 520
        for (let i = 0; i < 256; i++) {
          const y = b.readInt16LE(o + 8 + i * 2)
          if (y === -32768) continue
          D.terrain.setColumn(cx * 16 + (i % 16), cz * 16 + (i >> 4), y, b[cb + i])
        }
      }
      res.writeHead(204); res.end()
    })
  } else { res.writeHead(404); res.end() }
})
ing.on('error', (e) => log('ingest server error:', e.message))
ing.listen(INGEST_PORT, '127.0.0.1', () => log('ingest (private) on http://127.0.0.1:' + INGEST_PORT))
