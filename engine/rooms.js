// Alla Sonos-rum, händelsestyrt (2026-11-28).
//
// Huvudmotorn i index.js följer ETT rum (TV-bilden, molnet, lotus). Den här modulen
// följer alla rum vid sidan om, med samma princip: varje rums koordinator pushar
// AVTransport- och RenderingControl-NOTIFY, kroppen är sanningen. Positionen förankras
// med ett GetPositionInfo vid play/paus/låtbyte och räknas lokalt däremellan.
// Rumsindelningen (vilka högtalare som spelar ihop) läses från ZoneGroupTopology en
// gång i minuten; nya rum prenumereras, borttagna avprenumereras.
//
// Ut: GET /api/rooms (ögonblicksbild) och GET /api/rooms/events (SSE, en rad per ändring).
// Huvudmotorns /api/status, /api/events och molnpushen är oförändrade.

const http = require('http');

const TOPOLOGY_MS = 60 * 1000;
const SUB_TIMEOUT_S = 300;
const SUB_RENEW_MS = 240 * 1000;
const SERVICES = {
  avt: { label: 'AVTransport', path: '/MediaRenderer/AVTransport/Event' },
  rc: { label: 'RenderingControl', path: '/MediaRenderer/RenderingControl/Event' }
};

function decodeOnce(s) {
  return s == null ? s : String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function soap(ip, action, body, timeout = 2000) {
  const xml = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>${body}</s:Body></s:Envelope>`;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: ip, port: 1400, path: '/MediaRenderer/AVTransport/Control', method: 'POST', timeout,
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', 'SOAPAction': `"urn:schemas-upnp-org:service:AVTransport:1#${action}"`, 'Content-Length': Buffer.byteLength(xml) }
    }, (res) => { let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve(d)); });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end(xml);
  });
}

function createRooms({ log, port, getNetworkIP, parseLastChange, extractDidl, extractTag, parseTime, discoverRooms, fetchZoneTopology }) {
  const rooms = new Map();       // koordinatorns uuid → rum
  const clients = [];            // SSE
  let seedIps = [];              // högtalare att läsa topologin från
  let topologyAt = 0;
  let topoTimer = null;
  const stats = { avt: 0, rc: 0, anchors: 0, topology: 0 };

  // ---------- tillstånd → utdata ----------
  function positionMs(r) {
    if (r.pos.relMs == null) return null;
    if (r.transportState !== 'PLAYING' || !(r.durationMs > 0)) return r.pos.relMs;
    return Math.min(r.pos.relMs + (Date.now() - r.pos.anchorAt), r.durationMs);
  }

  function sourceOf(r) {
    const uri = r.trackURI || '';
    if (uri.startsWith('x-sonos-htastream')) return 'tv';
    if (uri.startsWith('x-rincon-stream')) return 'linein';
    if (r.didl?.upnpClass?.includes('audioBroadcast') || uri.startsWith('x-sonosapi-stream') || uri.startsWith('x-rincon-mp3radio')) return 'radio';
    return r.trackURI ? 'track' : null;
  }

  function publicRoom(r) {
    const d = r.didl || {};
    let title = decodeOnce(d.title) || null, artist = decodeOnce(d.creator) || null;
    const stream = decodeOnce(d.streamContent);
    if (stream && !artist) { const i = stream.indexOf(' - '); if (i > 0) { artist = stream.slice(0, i); title = stream.slice(i + 3); } else title = stream; }
    let art = decodeOnce(d.albumArtURI) || null;
    if (art && art.startsWith('/')) art = `http://${r.ip}:1400${art}`;
    return {
      name: r.name, uuid: r.uuid, ip: r.ip, members: r.members,
      transportState: r.transportState, playing: r.transportState === 'PLAYING',
      source: sourceOf(r), trackName: title, artistName: artist, albumName: decodeOnce(d.album) || null, albumArtUri: art,
      durationMillis: r.durationMs, positionMillis: positionMs(r),
      volume: r.volume, mute: r.mute,
      subscribed: !!(r.subs.avt.sid && r.subs.rc.sid),
      updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null
    };
  }

  function snapshot() {
    const list = [...rooms.values()].map(publicRoom)
      .sort((a, b) => (b.playing - a.playing) || a.name.localeCompare(b.name, 'sv'));
    return { ok: true, rooms: list, topologyAt: topologyAt ? new Date(topologyAt).toISOString() : null };
  }

  function emit(r) {
    if (!clients.length) return;
    const msg = `data: ${JSON.stringify({ source: 'room', room: publicRoom(r) })}\n\n`;
    for (let i = clients.length - 1; i >= 0; i--) { try { clients[i].write(msg); } catch (e) { clients.splice(i, 1); } }
  }

  // ---------- position: ETT anrop vid play/paus/låtbyte ----------
  async function anchor(r) {
    if (r.anchoring) return;
    r.anchoring = true;
    try {
      const xml = await soap(r.ip, 'GetPositionInfo', '<u:GetPositionInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetPositionInfo>');
      const rel = parseTime(extractTag(xml, 'RelTime'));
      if (rel != null) { r.pos.relMs = rel; r.pos.anchorAt = Date.now(); stats.anchors++; }
      const dur = parseTime(extractTag(xml, 'TrackDuration'));
      if (dur != null) r.durationMs = dur;
    } catch (e) {
      log.debug(`[ROOMS] position ${r.name}: ${e.message}`);
    } finally { r.anchoring = false; }
  }

  // ---------- NOTIFY ----------
  function onNotify(uuid, kind, body) {
    const r = rooms.get(uuid);
    if (!r) return;
    const vars = parseLastChange(body);
    if (!vars) return;
    if (kind === 'rc') {
      stats.rc++;
      let changed = false;
      if ('Volume' in vars) { const v = parseInt(vars.Volume, 10); if (!isNaN(v) && v !== r.volume) { r.volume = v; changed = true; } }
      if ('Mute' in vars) { const m = vars.Mute === '1'; if (m !== r.mute) { r.mute = m; changed = true; } }
      if (changed) { r.updatedAt = Date.now(); emit(r); }
      return;
    }
    stats.avt++;
    const prevState = r.transportState;
    const prevKey = `${r.trackURI}|${r.didl?.title}|${r.didl?.creator}`;
    const frozen = positionMs(r);
    if ('TransportState' in vars) r.transportState = vars.TransportState || null;
    if ('CurrentTrackURI' in vars) r.trackURI = vars.CurrentTrackURI || null;
    if ('CurrentTrackDuration' in vars) r.durationMs = parseTime(vars.CurrentTrackDuration);
    if ('CurrentTrackMetaData' in vars) r.didl = vars.CurrentTrackMetaData ? (extractDidl(vars.CurrentTrackMetaData) || null) : null;
    const trackChanged = `${r.trackURI}|${r.didl?.title}|${r.didl?.creator}` !== prevKey;
    const stateChanged = r.transportState !== prevState;
    if (trackChanged) { r.pos.relMs = 0; r.pos.anchorAt = Date.now(); }
    else if (stateChanged && prevState === 'PLAYING' && frozen != null) { r.pos.relMs = frozen; r.pos.anchorAt = Date.now(); }
    r.updatedAt = Date.now();
    if ((trackChanged || stateChanged || !r.pos.anchorAt) && r.transportState) anchor(r).then(() => emit(r));
    else emit(r);
  }

  // ---------- prenumerationer ----------
  function subscribe(r, key) {
    const sub = r.subs[key];
    clearTimeout(sub.timer);
    const headers = sub.sid
      ? { 'SID': sub.sid, 'TIMEOUT': `Second-${SUB_TIMEOUT_S}` }
      : { 'CALLBACK': `<http://${getNetworkIP()}:${port}/api/rooms-callback/${encodeURIComponent(r.uuid)}/${key}>`, 'NT': 'upnp:event', 'TIMEOUT': `Second-${SUB_TIMEOUT_S}` };
    const renewing = !!sub.sid;
    const retry = (why) => {
      sub.sid = null;
      const ms = Math.min(5000 * Math.pow(2, Math.min(sub.retries++, 5)), 120000);
      if (sub.retries <= 2 || sub.retries % 10 === 0) log.warn(`⚠️ [ROOMS] ${r.name} ${SERVICES[key].label}: ${why} — nytt försök om ${Math.round(ms / 1000)} s`);
      sub.timer = setTimeout(() => { if (rooms.get(r.uuid) === r) subscribe(r, key); }, ms);
    };
    const req = http.request({ hostname: r.ip, port: 1400, path: SERVICES[key].path, method: 'SUBSCRIBE', timeout: 5000, headers }, (res) => {
      res.resume();
      if (res.statusCode === 200 && (res.headers.sid || renewing)) {
        if (res.headers.sid) sub.sid = res.headers.sid;
        sub.retries = 0;
        if (!renewing) log.info(`📡 [ROOMS] ${r.name}: prenumererar på ${SERVICES[key].label}`);
        sub.timer = setTimeout(() => { if (rooms.get(r.uuid) === r) subscribe(r, key); }, SUB_RENEW_MS);
      } else retry(`HTTP ${res.statusCode}`);
    });
    req.on('error', (e) => retry(e.message));
    req.on('timeout', () => { req.destroy(); retry('timeout'); });
    req.end();
  }

  function unsubscribe(r) {
    for (const key of Object.keys(SERVICES)) {
      const sub = r.subs[key];
      clearTimeout(sub.timer);
      if (!sub.sid) continue;
      const req = http.request({ hostname: r.ip, port: 1400, path: SERVICES[key].path, method: 'UNSUBSCRIBE', headers: { 'SID': sub.sid }, timeout: 2000 });
      req.on('error', () => {}); req.on('timeout', () => req.destroy()); req.end();
      sub.sid = null;
    }
  }

  // ---------- rumsindelning ----------
  async function refreshTopology() {
    let groups = [];
    for (const ip of [...new Set([...[...rooms.values()].map(r => r.ip), ...seedIps])]) {
      try { groups = await fetchZoneTopology(ip); if (groups.length) break; } catch (e) {}
    }
    if (!groups.length) {
      try { const found = await discoverRooms(4000); seedIps = found.devices.map(d => d.ip); groups = found.rooms.map(x => ({ roomName: x.name, coordinatorUuid: x.uuid, coordinatorIp: x.ip, members: x.members || [] })); } catch (e) {}
    }
    if (!groups.length) return;
    stats.topology++;
    topologyAt = Date.now();
    seedIps = [...new Set(groups.flatMap(g => g.members.map(m => m.ip)).filter(Boolean))];
    const seen = new Set();
    for (const g of groups) {
      if (!g.coordinatorIp) continue;
      seen.add(g.coordinatorUuid);
      const members = g.members.filter(m => !m.invisible).map(m => m.name);
      const name = [...new Set(members)].join(' + ') || g.roomName;
      let r = rooms.get(g.coordinatorUuid);
      if (r && r.ip !== g.coordinatorIp) { unsubscribe(r); rooms.delete(r.uuid); r = null; }
      if (!r) {
        r = {
          uuid: g.coordinatorUuid, ip: g.coordinatorIp, name, members,
          transportState: null, trackURI: null, durationMs: null, didl: null, volume: null, mute: null,
          pos: { relMs: null, anchorAt: 0 }, updatedAt: 0, anchoring: false,
          subs: { avt: { sid: null, timer: null, retries: 0 }, rc: { sid: null, timer: null, retries: 0 } }
        };
        rooms.set(r.uuid, r);
        subscribe(r, 'avt'); subscribe(r, 'rc');
      } else if (r.name !== name) { r.name = name; r.members = members; emit(r); }
    }
    for (const [uuid, r] of rooms) {
      if (!seen.has(uuid)) { log.info(`[ROOMS] ${r.name} spelar inte längre som eget rum`); unsubscribe(r); rooms.delete(uuid); }
    }
  }

  function start(initialIps = []) {
    seedIps = initialIps.filter(Boolean);
    const tick = () => refreshTopology().catch((e) => log.warn(`⚠️ [ROOMS] topologi: ${e.message}`));
    tick();
    topoTimer = setInterval(tick, TOPOLOGY_MS);
    topoTimer.unref?.();
  }

  function stop() {
    clearInterval(topoTimer);
    for (const r of rooms.values()) unsubscribe(r);
  }

  function addClient(res) {
    clients.push(res);
    res.on('close', () => { const i = clients.indexOf(res); if (i >= 0) clients.splice(i, 1); });
    res.write(`data: ${JSON.stringify({ source: 'rooms', ...snapshot() })}\n\n`);
  }

  function health() {
    const list = [...rooms.values()];
    return { rooms: list.length, subscribed: list.filter(r => r.subs.avt.sid && r.subs.rc.sid).length, sseClients: clients.length, ...stats, topologyAt: topologyAt ? new Date(topologyAt).toISOString() : null };
  }

  return { start, stop, onNotify, snapshot, addClient, health };
}

module.exports = { createRooms };
