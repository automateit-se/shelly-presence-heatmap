// Runs heatmap.js in a made-up Shelly: the device's script API (Shelly, MQTT, Timer, print) with events, timers
// and RPC answers driven by the test. All names, ids and topics are made up.
import fs from 'node:fs';
import vm from 'node:vm';

export function device({ prefix = '9999/obj/shelly/presence', connected = true, zones = {}, debug = false, kvs } = {}) {
  const sent = [];
  const printed = [];
  const timers = [];
  const handlers = [];
  const calls = [];
  let clock = 1_800_000_000;
  const api = {
    print: (s) => printed.push(String(s)),
    MQTT: { isConnected: () => sim.connected, publish: (topic, message, qos, retain) => sent.push({ topic, payload: JSON.parse(message), qos, retain }) },
    Timer: { set: (ms, repeat, fn) => timers.push({ ms, repeat, fn, due: clock + ms / 1000 }) },
    Shelly: {
      getComponentStatus: (k) => (k === 'sys' ? { unixtime: clock } : null),
      getComponentConfig: (k) => (k === 'mqtt' ? { topic_prefix: prefix } : null),
      addEventHandler: (fn) => handlers.push(fn),
      call: (method, params, cb) => {
        calls.push(method);
        if (method === 'KVS.Get') return kvs === undefined ? cb(null, -114, 'not found') : cb({ etag: 'x', value: kvs }, 0, '');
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
  };
  const src = fs.readFileSync(new URL('../heatmap.js', import.meta.url), 'utf8').replace('DEBUG: false', `DEBUG: ${debug}`);
  const sim = {
    sent,
    printed,
    calls,
    connected,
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
  };
  vm.runInNewContext(src, api, { filename: 'heatmap.js' });
  return sim;
}
