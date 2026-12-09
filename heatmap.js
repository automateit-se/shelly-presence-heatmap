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

// The settings below can also be set without editing the script, in the device's KVS (key "heatmap", a JSON object
// with any of them, e.g. {"PERIOD_S": 60, "SHAPE_S": 900}); they are read when the script starts.
var CONFIG = {
  PERIOD_S: 300, // how often the sums are published
  MAX_GAP_S: 5, // a longer gap between two positions counts as this long (the person may have left)
  LIVE_TRACK_S: 50, // how often live tracking is asked to keep going
  SHAPE_S: 3600, // how often the area's shape (grid, zones) is published again
  COLS: 16, // the grid of the device's own app: 16 × 16 cells of 0.5 m, the sensor in the middle of the top edge
  ROWS: 16,
  CELL_M: 0.5,
  X_MIN: -8, // the leftmost grid line, in cells from the sensor (-8 = 4 m to the left)
  DEBUG: false,
};

var cells = {}; // index -> seconds
var total = 0;
var outside = 0; // positions outside the grid since the last publish
var lastTs = 0; // time of the previous position, 0 = none (no one in the room)
var prefix = '';

function log(s) {
  if (CONFIG.DEBUG) print('heatmap: ' + s);
}

function now() {
  var sys = Shelly.getComponentStatus('sys');
  return sys && sys.unixtime ? sys.unixtime : 0;
}

/** The cell index of a position in metres (x across, y away from the sensor), or -1 outside the grid. */
function cellOf(x, y) {
  var c = Math.floor(x / CONFIG.CELL_M) - CONFIG.X_MIN;
  var r = Math.floor(y / CONFIG.CELL_M);
  if (c < 0 || c >= CONFIG.COLS || r < 0 || r >= CONFIG.ROWS) return -1;
  return r * CONFIG.COLS + c;
}

/** Positions from a live tracking event: each object's time since the previous event goes to its cell. */
function onTrack(objects, ts) {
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
    total += dt;
  }
}

function publish(sub, value, msg) {
  if (!prefix || !MQTT.isConnected()) return false;
  MQTT.publish(prefix + '/' + sub, JSON.stringify({ value: value, timestamp: now(), msg: msg }), 1, false);
  return true;
}

/** The sums since the last time; kept for the next period while MQTT is not connected. */
function publishCells() {
  var c = {};
  var keys = Object.keys(cells);
  for (var i = 0; i < keys.length; i++) {
    var s = Math.round(cells[keys[i]]);
    if (s > 0) c[keys[i]] = s;
  }
  if (!publish('cells', Math.round(total), JSON.stringify({ v: 1, g: [CONFIG.COLS, CONFIG.ROWS], c: c }))) return;
  log('cells ' + Math.round(total) + ' s, ' + keys.length + ' cells' + (outside ? ', ' + outside + ' positions outside the grid' : ''));
  cells = {};
  total = 0;
  outside = 0;
}

function hex(rgb) {
  if (!rgb || rgb.length !== 3) return '';
  var s = '#';
  for (var i = 0; i < 3; i++) {
    var h = Math.max(0, Math.min(255, Math.round(rgb[i]))).toString(16);
    s += h.length < 2 ? '0' + h : h;
  }
  return s;
}

/** A zone's area (segments [x0, y0, x1, y1] in cells from the sensor) as rects in grid cells. */
function rectsOf(area) {
  var out = [];
  for (var i = 0; area && i < area.length; i++) {
    var a = area[i];
    out.push([a[0] - CONFIG.X_MIN, a[1], a[2] - CONFIG.X_MIN, a[3]]);
  }
  return out;
}

/** Reads the zones (PresenceZone 200 …) and publishes the area's shape. */
function publishShape() {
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
    var shape = { v: 1, g: [CONFIG.COLS, CONFIG.ROWS], cell: CONFIG.CELL_M, unit: 's', origin: [-CONFIG.X_MIN, 0], zones: zones };
    if (publish('shape', zones.length, JSON.stringify(shape))) log('shape with ' + zones.length + ' zones');
  }
  next(200, 0);
}

function keepTracking() {
  Shelly.call('Presence.LiveTrack', {}, function (r, err, msg) {
    if (err) log('LiveTrack: ' + err + ' ' + msg);
  });
}

/** Settings from the device's KVS (key "heatmap") over the defaults: known keys, of the same type, numbers above 0. */
function loadSettings(done) {
  Shelly.call('KVS.Get', { key: 'heatmap' }, function (r, err) {
    if (!err && r && r.value !== undefined) {
      var o = r.value;
      if (typeof o === 'string') {
        try {
          o = JSON.parse(o);
        } catch (e) {
          o = null;
          print('heatmap: KVS "heatmap" is not JSON, the defaults are used');
        }
      }
      var keys = Object.keys(CONFIG);
      for (var i = 0; o && i < keys.length; i++) {
        var k = keys[i];
        var v = o[k];
        if (typeof v === typeof CONFIG[k] && (typeof v !== 'number' || (k === 'X_MIN' ? true : v > 0))) CONFIG[k] = v;
      }
    }
    done();
  });
}

function start() {
  var mqtt = Shelly.getComponentConfig('mqtt');
  prefix = mqtt && mqtt.topic_prefix ? mqtt.topic_prefix : '';
  if (!prefix) print('heatmap: set an MQTT prefix (Settings → MQTT), e.g. <client id>/obj/shelly/presence');
  Shelly.addEventHandler(function (e) {
    if (!e || !e.info || e.info.component !== 'presence') return;
    if (e.info.event === 'track') onTrack(e.info.object, e.info.ts || now());
    else if (e.info.event === 'no_track') lastTs = 0;
  });
  keepTracking();
  Timer.set(CONFIG.LIVE_TRACK_S * 1000, true, keepTracking);
  Timer.set(CONFIG.PERIOD_S * 1000, true, publishCells);
  Timer.set(CONFIG.SHAPE_S * 1000, true, publishShape);
  // the shape once MQTT is up after a start
  Timer.set(10000, false, publishShape);
  log('every ' + CONFIG.PERIOD_S + ' s, shape every ' + CONFIG.SHAPE_S + ' s');
}

loadSettings(start);
