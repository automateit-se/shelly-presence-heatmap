// Runs heatmap.js in a made-up Shelly: the device's script API (Shelly, MQTT, Timer, print, KVS, HTTP.Request)
// with events, timers and a small made-up IoT Open driven by the test. All names, ids, keys and topics are made up.
import fs from 'node:fs';
import vm from 'node:vm';

/** A made-up IoT Open: one installation (id 77, client id 9999), its devices and functions. */
export function iotOpen({ down = false } = {}) {
  const db = { down, devices: [], functions: [], requests: [], nextId: 500, hold: false, held: [] };
  /** With hold set, answers wait (made when asked, delivered by release()), like a slow server. */
  db.release = () => {
    while (db.held.length) db.held.shift()();
  };
  db.handle = ({ method, url, headers, body }) => {
    db.requests.push(`${method} ${url.replace('https://lynx.example/api/v2', '')}`);
    if (db.down) return null;
    if (headers['X-API-Key'] !== 'test-key') return { code: 401, body: '{"message":"no"}' };
    const u = new URL(url);
    const path = u.pathname.replace('/api/v2', '');
    const ok = (d) => ({ code: 200, body: JSON.stringify(d) });
    if (method === 'GET' && path === '/installation') return ok([{ id: 12, client_id: 1111 }, { id: 77, client_id: 9999 }]);
    let m;
    if ((m = path.match(/^\/devicex\/77\/(\d+)$/)) && method === 'GET') {
      const d = db.devices.find((x) => x.id === Number(m[1]));
      return d ? ok(d) : { code: 404, body: '{}' };
    }
    if (path === '/devicex/77' && method === 'GET') return ok(db.devices.filter((d) => [...u.searchParams].every(([k, v]) => d.meta[k] === v)));
    if (path === '/devicex/77' && method === 'POST') {
      const d = { ...JSON.parse(body), id: db.nextId++ };
      db.devices.push(d);
      return ok(d);
    }
    if (path === '/functionx/77' && method === 'GET') return ok(db.functions.filter((f) => [...u.searchParams].every(([k, v]) => f.meta[k] === v)));
    if (path === '/functionx/77' && method === 'POST') {
      const f = { ...JSON.parse(body), id: db.nextId++ };
      db.functions.push(f);
      return ok(f);
    }
    return { code: 404, body: '{}' };
  };
  return db;
}

export function device({ prefix = '9999/obj/shelly/presence', connected = true, zones = {}, debug = false, kvs, store = {}, cloud = null } = {}) {
  const sent = [];
  const printed = [];
  const timers = [];
  const handlers = [];
  const calls = [];
  const subs = {};
  let connectHandler = null;
  let clock = 1_800_000_000;
  let nextTimer = 1;
  const kv = { ...store };
  if (kvs !== undefined) kv.heatmap = kvs;
  const api = {
    print: (s) => printed.push(String(s)),
    MQTT: {
      isConnected: () => sim.connected,
      // like the firmware: true when queued, false when MQTT does not take it (sim.refuse)
      publish: (topic, message, qos, retain) => {
        if (sim.refuse) return false;
        sent.push({ topic, payload: JSON.parse(message), qos, retain });
        return true;
      },
      subscribe: (topic, cb) => (subs[topic] = cb),
      setConnectHandler: (cb) => (connectHandler = cb),
    },
    Timer: {
      set: (ms, repeat, fn) => {
        const t = { id: nextTimer++, ms, repeat, fn, due: clock + ms / 1000 };
        timers.push(t);
        return t.id;
      },
      clear: (id) => {
        const i = timers.findIndex((t) => t.id === id);
        if (i >= 0) timers.splice(i, 1);
      },
    },
    Shelly: {
      getComponentStatus: (k) => (k === 'sys' ? { unixtime: clock, cfg_rev: sim.rev } : null),
      getComponentConfig: (k) => (k === 'mqtt' ? { topic_prefix: prefix } : null),
      getDeviceInfo: () => ({ id: 'presence-test01', name: 'Testrum' }),
      addEventHandler: (fn) => handlers.push(fn),
      call: (method, params, cb) => {
        calls.push(method);
        // like firmware 2.2.0: KVS keys with dots are refused
        if ((method === 'KVS.Get' || method === 'KVS.Set') && String(params.key).includes('.')) return cb(null, -103, "Invalid argument 'key': keys with dots are not supported!");
        if (method === 'KVS.Get') return params.key in kv ? cb({ etag: 'x', value: kv[params.key] }, 0, '') : cb(null, -114, 'not found');
        if (method === 'KVS.Set') {
          kv[params.key] = params.value;
          return cb({ etag: 'y' }, 0, '');
        }
        if (method === 'HTTP.Request') {
          const r = cloud ? cloud.handle(params) : null;
          const answer = () => (r ? cb(r, 0, '') : cb(null, -104, 'timeout'));
          if (cloud && cloud.hold) return cloud.held.push(answer);
          return answer();
        }
        if (method === 'PresenceZone.GetConfig') {
          const z = zones[params.id];
          return z ? cb(z, 0, '') : cb(null, -105, 'not found');
        }
        cb({}, 0, '');
      },
    },
    JSON,
    Math,
    Object,
    // not in Shelly's script engine (firmware 2.2.0): undefined here too, so a use of them fails the tests
    encodeURIComponent: undefined,
    decodeURIComponent: undefined,
    isFinite: undefined,
    Number: undefined,
    String: undefined,
  };
  const src = fs.readFileSync(new URL('../heatmap.js', import.meta.url), 'utf8').replace('DEBUG: false', `DEBUG: ${debug}`);
  const sim = {
    sent,
    printed,
    calls,
    kv,
    connected,
    /** MQTT is connected but refuses to queue messages (MQTT.publish returns false). */
    refuse: false,
    get now() {
      return clock;
    },
    /** Moves the clock, running the timers that fall due. */
    advance(s) {
      const end = clock + s;
      for (;;) {
        const t = timers.filter((x) => x.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!t) break;
        clock = t.due;
        if (t.repeat) t.due += t.ms / 1000;
        else timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
      clock = end;
    },
    track(objects) {
      for (const h of handlers) h({ component: 'presence', info: { component: 'presence', event: 'track', object: objects, ts: clock } });
    },
    noTrack() {
      for (const h of handlers) h({ component: 'presence', info: { component: 'presence', event: 'no_track', ts: clock } });
    },
    /** The device's configuration revision (sys cfg_rev): moved by any change of its settings. */
    rev: 10,
    zones,
    /** A setting of the device changed: the revision moves, and the component reports config_changed. */
    configChanged(component = 'presencezone:200', event = true) {
      sim.rev++;
      if (event) for (const h of handlers) h({ component, info: { component, event: 'config_changed', ts: clock } });
    },
    shapes() {
      return sent.filter((m) => m.topic.endsWith('/shape'));
    },
    /** The dashboard asks for live positions. */
    want() {
      const t = `${prefix.split('/')[0]}/live/${prefix.split('/').slice(1).join('/').replace(/^obj\//, '')}/want`;
      subs[t]?.(t, '{"value":1}');
    },
    lives() {
      return sent.filter((m) => m.topic.includes('/live/'));
    },
    /** IoT Open's event that a device changed. */
    deviceEvent() {
      subs['9999/evt/devicex/updated']?.('9999/evt/devicex/updated', '{}');
    },
    reconnect() {
      connectHandler?.();
    },
    subs,
  };
  vm.runInNewContext(src, api, { filename: 'heatmap.js' });
  return sim;
}
