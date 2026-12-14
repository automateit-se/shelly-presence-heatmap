// Shelly Presence Gen4: time spent per 0.5 × 0.5 m cell, published to IoT Open over the device's own MQTT.
//
// The radar's live tracking gives everyone's position a few times a second. This script adds, for each position,
// the time since the previous one (at most MAX_GAP_S) to the cell it is in, and every PERIOD_S publishes the sums:
//
//   <prefix>/cells  {"value": <seconds in all cells>, "timestamp": <unix>, "msg": "{\"v\":1,\"g\":[16,16],\"c\":{\"37\":12}}"}
//   <prefix>/shape  {"value": <zones>, "timestamp": <unix>, "msg": "{\"v\":1,\"g\":[16,16],\"cell\":0.5,…,\"zones\":[…]}"}
//
// <prefix> is the MQTT prefix set on the device (Settings → MQTT), e.g. "1234/obj/shelly/presence" for IoT Open's
// client id 1234. Only sums leave the device: no positions, no times of single visits.

// Settings: the defaults below, over them the device's KVS (key "heatmap", a JSON object, e.g. {"PERIOD_S": 60}),
// and over those the metadata of the script's own device in IoT Open (heatmap.period_s …), read at start and again
// when IoT Open says a device changed (evt/devicex/updated). With an API key in the KVS ("heatmap_key"), the script
// makes that device and its two functions itself the first time.
var CONFIG = {
  PERIOD_S: 300, // how often the sums are published
  MAX_GAP_S: 5, // a longer gap between two positions counts as this long (the person may have left)
  LIVE_TRACK_S: 50, // how often live tracking is asked to keep going
  COLS: 16, // the grid of the device's own app: 16 × 16 cells of 0.5 m, the sensor in the middle of the top edge
  ROWS: 16,
  CELL_M: 0.5,
  X_MIN: -8, // the leftmost grid line, in cells from the sensor (-8 = 4 m to the left)
  FLIP_X: true, // the sensor counts x the other way than its app draws it: mirror, so the map looks like the app
  LIVE: 'auto', // positions in real time on live/…: 'auto' on request (a minute per ask), 'on' always, 'off' never
  TRAIL_S: 15, // how long the dashboard keeps the live trail as a fading line (1-600 s)
  DEBUG: false,
};

var cells = {}; // index -> seconds (what was left after rounding at the last publish is carried over)
var outside = 0; // positions outside the grid since the last publish
var lastTs = 0; // time of the previous position, 0 = none (no one in the room)
var prefix = '';
var clientId = ''; // the first part of the prefix
var base = ''; // the rest: the topics in IoT Open, e.g. obj/shelly/presence
var key = ''; // IoT Open API key (KVS "heatmap_key"); none = KVS settings only
var server = 'https://lynx.iotopen.se';
var iid = 0; // installation
var devId = 0; // the script's device in IoT Open (KVS "heatmap_device")
var timers = {};
var refreshing = false;
var refreshAgain = false; // IoT Open changed while it was being read: read again when done
var pendingSince = 0; // when the oldest device event still waiting came
var subscribed = false;
var pending = null;
var lastShape = ''; // the shape last published (JSON); a new one is published only when it differs
var shapeDue = false; // a shape is waiting for MQTT
var readingShape = false;
var shapeAgain = false; // a change came while the zones were being read
var lastRev = -1; // the device's configuration revision (sys cfg_rev) when the zones were last read
var liveTopic = ''; // live/<base> without a leading obj/: IoT Open passes live/… on to subscribers without keeping it
var liveUntil = 0; // 'auto': positions are sent until then (a minute after the latest ask)
var liveEmpty = false; // the empty list was sent after the room emptied
var lastObjects = []; // the latest positions from live tracking
var lastTrack = 0; // when they came (device time)
var lastLiveSent = 0; // when positions were last sent on live/…
var subscribedLive = false;
var LIVE_MODES = ['auto', 'on', 'off'];

// allowed range of each number setting, and whether it must be a whole number
var LIMITS = {
  PERIOD_S: [10, 86400, true],
  MAX_GAP_S: [0.1, 60, false],
  LIVE_TRACK_S: [5, 600, true],
  COLS: [1, 64, true],
  ROWS: [1, 64, true],
  CELL_M: [0.1, 5, false],
  X_MIN: [-64, 64, true],
  TRAIL_S: [1, 600, true],
};
var EVENT_WAIT_MAX_S = 30; // device events that keep coming delay reading IoT Open again at most this long

// device metadata -> setting
var META = { 'heatmap.period_s': 'PERIOD_S', 'heatmap.max_gap_s': 'MAX_GAP_S', 'heatmap.x_min': 'X_MIN', 'heatmap.flip_x': 'FLIP_X', 'heatmap.live': 'LIVE', 'heatmap.trail_s': 'TRAIL_S', 'heatmap.debug': 'DEBUG' };

// Shelly's script engine lacks some of JavaScript's built-ins (encodeURIComponent, isFinite …): these few helpers
// use only what it has.
var HEX = '0123456789abcdef';

/** A number from a number or a numeric string, or NaN. */
function num(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || v === '' || v === ' ') return NaN;
  return v * 1;
}

function finite(v) {
  return typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity;
}

/** A value for a URL's query: letters, digits and - _ . ~ / as they are, other ASCII as %XX. */
function q(s) {
  s = '' + s;
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    var ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95 || c === 46 || c === 126 || c === 47;
    out += ok ? s.charAt(i) : '%' + HEX.charAt((c >> 4) & 15) + HEX.charAt(c & 15);
  }
  return out;
}

function log(s) {
  if (CONFIG.DEBUG) print('heatmap: ' + s);
}

function now() {
  var sys = Shelly.getComponentStatus('sys');
  return sys && sys.unixtime ? sys.unixtime : 0;
}

/** The cell index of a position in metres (x across, y away from the sensor), or -1 outside the grid. */
function cellOf(x, y) {
  if (!finite(x) || !finite(y)) return -1; // an object without a usable position
  var c = Math.floor((CONFIG.FLIP_X ? -x : x) / CONFIG.CELL_M) - CONFIG.X_MIN;
  var r = Math.floor(y / CONFIG.CELL_M);
  if (c < 0 || c >= CONFIG.COLS || r < 0 || r >= CONFIG.ROWS) return -1;
  return r * CONFIG.COLS + c;
}

/** Positions from a live tracking event: each object's time since the previous event goes to its cell. */
function streaming() {
  if (!liveTopic || CONFIG.LIVE === 'off') return false;
  return CONFIG.LIVE === 'on' || now() < liveUntil;
}

/** Everyone's position now, in grid units (like the cells: mirrored, from the grid's corner), on live/…/positions. */
function publishLive(objects) {
  if (!prefix || !MQTT.isConnected()) return;
  var p = [];
  for (var i = 0; objects && i < objects.length; i++) {
    if (!finite(objects[i].x) || !finite(objects[i].y)) continue;
    var c = (CONFIG.FLIP_X ? -objects[i].x : objects[i].x) / CONFIG.CELL_M - CONFIG.X_MIN;
    var r = objects[i].y / CONFIG.CELL_M;
    if (c >= 0 && c <= CONFIG.COLS && r >= 0 && r <= CONFIG.ROWS) p.push([Math.round(c * 100) / 100, Math.round(r * 100) / 100]);
  }
  MQTT.publish(clientId + '/' + liveTopic + '/positions', JSON.stringify({ value: p.length, timestamp: now(), msg: JSON.stringify({ v: 1, p: p }) }), 0, false);
  lastLiveSent = now();
}

/** The positions now: the latest ones while tracking goes on, else none (the radar is quiet in an empty room). */
function current() {
  return now() - lastTrack <= 3 ? lastObjects : [];
}

/** While streaming in an empty room, an empty list every 5 s: the dashboard then knows the sensor is there. */
function liveHeartbeat() {
  if (streaming() && now() - lastLiveSent >= 5) publishLive(current());
}

function onTrack(objects, ts) {
  lastObjects = objects || [];
  lastTrack = now();
  if (streaming()) {
    publishLive(objects);
    liveEmpty = false;
  }
  var dt = lastTs ? ts - lastTs : 0;
  if (dt > CONFIG.MAX_GAP_S) dt = CONFIG.MAX_GAP_S;
  if (dt < 0) dt = 0;
  lastTs = ts;
  if (!dt || !objects) return;
  for (var i = 0; i < objects.length; i++) {
    var o = objects[i];
    var k = cellOf(o.x, o.y);
    if (k < 0) {
      outside++;
      continue;
    }
    cells[k] = (cells[k] || 0) + dt;
  }
}

/** True when MQTT took the message (queued it); false when it is not connected or refused it. */
function publish(sub, value, msg) {
  if (!prefix || !MQTT.isConnected()) return false;
  return MQTT.publish(prefix + '/' + sub, JSON.stringify({ value: value, timestamp: now(), msg: msg }), 1, false) !== false;
}

/**
 * The sums since the last time, in whole seconds; kept for the next period while MQTT does not take them. What
 * rounding leaves of a cell (e.g. two short visits of 0.25 s) is carried over, so the cells always add up to the
 * total and short visits are counted once they add up.
 */
function publishCells() {
  var c = {};
  var rest = {};
  var sum = 0;
  var keys = Object.keys(cells);
  for (var i = 0; i < keys.length; i++) {
    var s = Math.round(cells[keys[i]]);
    if (s > 0) {
      c[keys[i]] = s;
      sum += s;
    }
    var left = cells[keys[i]] - (s > 0 ? s : 0); // below 0 when rounded up: taken off the next time
    if (left > 0.001 || left < -0.001) rest[keys[i]] = left;
  }
  if (!publish('cells', sum, JSON.stringify({ v: 1, g: [CONFIG.COLS, CONFIG.ROWS], c: c }))) return false;
  log('cells ' + sum + ' s, ' + keys.length + ' cells' + (outside ? ', ' + outside + ' positions outside the grid' : ''));
  cells = rest;
  outside = 0;
  return true;
}

/** The grid's geometry: a cell index only means the same place while this stays the same. */
function geometry() {
  return CONFIG.COLS + ',' + CONFIG.ROWS + ',' + CONFIG.CELL_M + ',' + CONFIG.X_MIN + ',' + CONFIG.FLIP_X;
}

function hex(rgb) {
  if (!rgb || rgb.length !== 3) return '';
  var s = '#';
  for (var i = 0; i < 3; i++) {
    var v = Math.max(0, Math.min(255, Math.round(rgb[i])));
    s += HEX.charAt(v >> 4) + HEX.charAt(v & 15);
  }
  return s;
}

/** A zone's area (segments [x0, y0, x1, y1] in cells from the sensor) as rects in grid cells. */
function rectsOf(area) {
  var out = [];
  for (var i = 0; area && i < area.length; i++) {
    var a = area[i];
    var x0 = CONFIG.FLIP_X ? -a[0] : a[0];
    var x1 = CONFIG.FLIP_X ? -a[2] : a[2];
    out.push([x0 - CONFIG.X_MIN, a[1], x1 - CONFIG.X_MIN, a[3]]);
  }
  return out;
}

/**
 * Reads the zones (PresenceZone 200 …) and publishes the area's shape when it differs from the one last published
 * (or could not be sent then). IoT Open keeps the latest message, so an unchanged shape is not sent again.
 */
function publishShape() {
  if (readingShape) {
    shapeAgain = true;
    return;
  }
  readingShape = true;
  var zones = [];
  function next(id, misses) {
    if (misses >= 3 || id > 230) return done();
    Shelly.call('PresenceZone.GetConfig', { id: id }, function (r, err) {
      if (err || !r) return next(id + 1, misses + 1);
      if (r.enable !== false) zones.push({ name: r.name || 'Zon ' + id, color: hex(r.color), rects: rectsOf(r.area) });
      next(id + 1, 0);
    });
  }
  function done() {
    readingShape = false;
    var o = { v: 1, g: [CONFIG.COLS, CONFIG.ROWS], cell: CONFIG.CELL_M, unit: 's', origin: [-CONFIG.X_MIN, 0], zones: zones };
    if (liveTopic) {
      o.live = liveTopic;
      o.live_mode = CONFIG.LIVE;
      o.trail_s = Math.min(600, Math.max(1, Math.round(CONFIG.TRAIL_S)));
    }
    var shape = JSON.stringify(o);
    if (shape !== lastShape || shapeDue) {
      if (publish('shape', zones.length, shape)) {
        lastShape = shape;
        shapeDue = false;
        log('shape with ' + zones.length + ' zones');
      } else shapeDue = true;
    }
    if (shapeAgain) {
      shapeAgain = false;
      publishShape();
    }
  }
  next(200, 0);
}

/** The device's configuration changed (its revision counter moved): read the zones again. */
function checkConfig() {
  var sys = Shelly.getComponentStatus('sys');
  var rev = sys && sys.cfg_rev !== undefined ? sys.cfg_rev : -1;
  if (rev === lastRev) return;
  lastRev = rev;
  publishShape();
}

function keepTracking() {
  Shelly.call('Presence.LiveTrack', {}, function (r, err, msg) {
    if (err) log('LiveTrack: ' + err + ' ' + msg);
  });
}

/** Sets one setting from a KVS or metadata value (a string from metadata); false when it is not valid. */
function setValue(k, v) {
  var cur = CONFIG[k];
  if (typeof cur === 'boolean') {
    if (v === true || v === 'true' || v === '1' || v === 1) v = true;
    else if (v === false || v === 'false' || v === '0' || v === 0) v = false;
    else return false;
  } else if (typeof cur === 'string') {
    if (LIVE_MODES.indexOf(v) < 0) return false;
  } else if (typeof cur === 'number') {
    v = num(v);
    var lim = LIMITS[k];
    if (!finite(v) || (lim && (v < lim[0] || v > lim[1] || (lim[2] && v !== Math.floor(v))))) return false;
    if (!lim && v <= 0) return false;
  } else return false;
  CONFIG[k] = v;
  return true;
}

/** Settings from the device's KVS (key "heatmap"): known keys, of the right type, numbers within LIMITS. */
function applyKvs(o) {
  if (typeof o === 'string') {
    try {
      o = JSON.parse(o);
    } catch (e) {
      print('heatmap: KVS "heatmap" is not JSON, the defaults are used');
      return;
    }
  }
  var keys = Object.keys(CONFIG);
  for (var i = 0; o && i < keys.length; i++) if (o[keys[i]] !== undefined) setValue(keys[i], o[keys[i]]);
}

function kvsGet(k, cb) {
  Shelly.call('KVS.Get', { key: k }, function (r, err) {
    cb(!err && r ? r.value : undefined);
  });
}

function kvsSet(k, v) {
  Shelly.call('KVS.Set', { key: k, value: v }, function () {});
}

/** The KVS: settings, API key, server and the device id from before. */
function loadSettings(done) {
  kvsGet('heatmap', function (v) {
    if (v !== undefined) applyKvs(v);
    kvsGet('heatmap_key', function (k) {
      key = typeof k === 'string' ? k : '';
      kvsGet('heatmap_server', function (sv) {
        if (typeof sv === 'string' && sv.indexOf('https://') === 0) server = sv;
        kvsGet('heatmap_device', function (d) {
          devId = num(d) || 0;
          done();
        });
      });
    });
  });
}

// ---- IoT Open REST ----------------------------------------------------------------------------------------

/** cb(data) on success, cb(null, why) on failure; why "404" for a missing object. */
function api(method, path, body, cb) {
  var req = { method: method, url: server + '/api/v2' + path, headers: { 'X-API-Key': key, 'Content-Type': 'application/json' }, timeout: 20 };
  if (body) req.body = JSON.stringify(body);
  Shelly.call('HTTP.Request', req, function (r, err, msg) {
    if (err || !r) return cb(null, 'no answer (' + msg + ')');
    if (r.code < 200 || r.code >= 300) return cb(null, '' + r.code);
    var d = null;
    try {
      d = r.body ? JSON.parse(r.body) : null;
    } catch (e) {
      return cb(null, 'not JSON');
    }
    cb(d);
  });
}

function shellyId() {
  var info = Shelly.getDeviceInfo();
  return info && info.id ? info.id : 'shelly';
}

function shellyName() {
  var info = Shelly.getDeviceInfo();
  return info && info.name ? info.name : shellyId();
}

/** The settings as device metadata (strings). */
function settingsMeta() {
  var m = {};
  var ks = Object.keys(META);
  for (var i = 0; i < ks.length; i++) m[ks[i]] = '' + CONFIG[META[ks[i]]];
  return m;
}

/** Settings from the device's metadata; true when one changed. They are kept in the KVS for a start without IoT Open. */
function applyMeta(meta) {
  var changed = false;
  var ks = Object.keys(META);
  var geom = geometry();
  var old = {};
  var all = Object.keys(CONFIG);
  for (var a = 0; a < all.length; a++) old[all[a]] = CONFIG[all[a]];
  for (var i = 0; meta && i < ks.length; i++) {
    var k = META[ks[i]];
    var before = CONFIG[k];
    if (meta[ks[i]] !== undefined && setValue(k, meta[ks[i]]) && CONFIG[k] !== before) changed = true;
  }
  if (changed && geometry() !== geom) endPeriod(old);
  if (changed) {
    // every setting, so one set only in the KVS (e.g. the grid's size) is kept for the next start
    var o = {};
    for (var j = 0; j < all.length; j++) o[all[j]] = CONFIG[all[j]];
    kvsSet('heatmap', JSON.stringify(o));
    log('settings from IoT Open: every ' + CONFIG.PERIOD_S + ' s');
    schedule();
    publishShape(); // the grid's edge or mirroring may have changed
  }
  return changed;
}

/**
 * The grid changed (e.g. mirrored): the cells counted so far are indexes in the old grid, so they are published
 * with it now and the new period starts from zero. If MQTT does not take them they are dropped: a period must not
 * mix two grids.
 */
function endPeriod(old) {
  lastTs = 0;
  if (!Object.keys(cells).length) return;
  var keep = {};
  var all = Object.keys(CONFIG);
  for (var i = 0; i < all.length; i++) {
    keep[all[i]] = CONFIG[all[i]];
    CONFIG[all[i]] = old[all[i]];
  }
  var sent = publishCells();
  for (var j = 0; j < all.length; j++) CONFIG[all[j]] = keep[all[j]];
  if (!sent) print('heatmap: the grid changed while MQTT was down: the sums so far are dropped');
  cells = {}; // also what rounding left: it belongs to the old grid
  outside = 0;
}

/** The two functions, made when missing (found by topic). */
function ensureFunctions(done) {
  var name = shellyName();
  var want = [
    ['cells', 'heatmap', { name: 'Vistelse per ruta ' + name, unit: 's', format: '%d s', 'dashboard.widget': 'heatmap' }],
    ['shape', 'heatmap_shape', { name: 'Ytans form ' + name, visible: 'false' }],
  ];
  function next(i) {
    if (i >= want.length) return done();
    var topic = base + '/' + want[i][0];
    api('GET', '/functionx/' + iid + '?topic_read=' + q(topic), null, function (list, why) {
      if (why) return log('functions: ' + why), done();
      if (list && list.length) return next(i + 1);
      var meta = want[i][2];
      meta.topic_read = topic;
      meta.device_id = '' + devId;
      api('POST', '/functionx/' + iid, { type: want[i][1], installation_id: iid, meta: meta }, function (f, why2) {
        print('heatmap: ' + (why2 ? 'could not make the function ' + meta.name + ': ' + why2 : 'made the function ' + meta.name));
        next(i + 1);
      });
    });
  }
  next(0);
}

/** The device: by its id from before, else by heatmap.source, else made with the current settings. */
function findDevice(done) {
  function bySource() {
    api('GET', '/devicex/' + iid + '?heatmap.source=' + q(shellyId()), null, function (list, why) {
      if (why) return done(null, why);
      if (list && list.length) return done(list[0]);
      var meta = settingsMeta();
      meta.name = 'Värmekarta ' + shellyName();
      meta['heatmap.source'] = shellyId();
      api('POST', '/devicex/' + iid, { type: 'heatmap', installation_id: iid, meta: meta }, function (d, why2) {
        if (d) print('heatmap: made the device ' + meta.name + ' (' + d.id + ') in IoT Open');
        done(d, why2);
      });
    });
  }
  if (!devId) return bySource();
  api('GET', '/devicex/' + iid + '/' + devId, null, function (d, why) {
    if (d) return done(d);
    if (why === '404') return bySource();
    done(null, why);
  });
}

/** Reads the settings from IoT Open (making the device and functions the first time). */
function refresh() {
  if (!key || !clientId) return;
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  function end(why) {
    refreshing = false;
    if (why) print('heatmap: IoT Open: ' + why + ', the settings from before are used');
    if (refreshAgain) {
      refreshAgain = false;
      refresh();
    }
  }
  function withInstallation() {
    findDevice(function (d, why) {
      if (!d) return end(why);
      if (d.id !== devId) {
        devId = d.id;
        kvsSet('heatmap_device', '' + devId);
      }
      applyMeta(d.meta);
      ensureFunctions(function () {
        end();
      });
    });
  }
  if (iid) return withInstallation();
  api('GET', '/installation', null, function (list, why) {
    if (why) return end(why);
    for (var i = 0; list && i < list.length; i++) if ('' + list[i].client_id === clientId) iid = list[i].id;
    if (!iid) return end('the key has no installation with client id ' + clientId);
    withInstallation();
  });
}

/**
 * IoT Open says a device changed (any device, nothing more): read ours again, once the changes settle (3 s without
 * a new event), but at most EVENT_WAIT_MAX_S after the first one, so events that keep coming cannot put it off.
 */
function onDeviceEvent() {
  if (pending !== null) {
    if (now() - pendingSince >= EVENT_WAIT_MAX_S) return; // the timer set before runs soon
    Timer.clear(pending);
  } else pendingSince = now();
  pending = Timer.set(3000, false, function () {
    pending = null;
    refresh();
  });
}

/** Someone wants the positions ('auto'): send them for a minute from now. */
function onWant() {
  if (CONFIG.LIVE === 'auto') liveUntil = now() + 60;
  // answer at once, also when no one is there
  if (streaming()) publishLive(current());
}

function onConnect() {
  if (!subscribedLive && liveTopic) {
    MQTT.subscribe(clientId + '/' + liveTopic + '/want', onWant);
    subscribedLive = true;
  }
  if (!subscribed && clientId) {
    MQTT.subscribe(clientId + '/evt/devicex/updated', onDeviceEvent);
    subscribed = true;
  }
  // a shape that could not be sent, or none yet
  if (shapeDue || !lastShape) publishShape();
  // events sent while the connection was down are not kept: read again
  refresh();
}

/** (Re)starts the timers with the current settings. */
function schedule() {
  var names = Object.keys(timers);
  for (var i = 0; i < names.length; i++) Timer.clear(timers[names[i]]);
  timers.track = Timer.set(CONFIG.LIVE_TRACK_S * 1000, true, keepTracking);
  timers.cells = Timer.set(CONFIG.PERIOD_S * 1000, true, publishCells);
  // the configuration revision is a local lookup: cheap enough to check often
  timers.config = Timer.set(10000, true, checkConfig);
  timers.live = Timer.set(1000, true, liveHeartbeat);
}

function start() {
  var mqtt = Shelly.getComponentConfig('mqtt');
  prefix = mqtt && mqtt.topic_prefix ? mqtt.topic_prefix : '';
  var cut = prefix.indexOf('/');
  clientId = cut > 0 ? prefix.slice(0, cut) : '';
  base = cut > 0 ? prefix.slice(cut + 1) : '';
  liveTopic = base ? 'live/' + (base.indexOf('obj/') === 0 ? base.slice(4) : base) : '';
  if (!prefix) print('heatmap: set an MQTT prefix (Settings → MQTT), e.g. <client id>/obj/shelly/presence');
  Shelly.addEventHandler(function (e) {
    if (!e || !e.info) return;
    var c = '' + e.info.component;
    // a zone changed: read at once (the revision check would find it within 10 s anyway)
    if (e.info.event === 'config_changed' && c.indexOf('presence') === 0) return checkConfig();
    if (c !== 'presence') return;
    if (e.info.event === 'track') onTrack(e.info.object, e.info.ts || now());
    else if (e.info.event === 'no_track') {
      lastTs = 0;
      // the room is empty: an ask right after must not get the positions from before
      lastObjects = [];
      lastTrack = 0;
      // the room is empty: say so once, so the dots go
      if (streaming() && !liveEmpty) {
        publishLive([]);
        liveEmpty = true;
      }
    }
  });
  keepTracking();
  schedule();
  var sys = Shelly.getComponentStatus('sys');
  lastRev = sys && sys.cfg_rev !== undefined ? sys.cfg_rev : -1;
  MQTT.setConnectHandler(onConnect);
  if (MQTT.isConnected()) onConnect();
  log('every ' + CONFIG.PERIOD_S + ' s' + (key ? ', settings from IoT Open' : ''));
}

loadSettings(start);
