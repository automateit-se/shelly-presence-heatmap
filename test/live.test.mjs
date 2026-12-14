import { test } from 'node:test';
import assert from 'node:assert/strict';
import { device, iotOpen } from './sim.mjs';

const pos = (m) => JSON.parse(m.payload.msg).p;

test('auto: positions only after an ask, for a minute, on live/… and never in the sums topics', () => {
  const d = device();
  d.track([{ x: 0.2, y: 1.2 }]);
  d.advance(1);
  assert.equal(d.lives().length, 0);
  d.want();
  // the answer to the ask: the latest positions (a second old)
  assert.deepEqual(pos(d.lives()[0]), [[7.6, 2.4]]);
  d.track([{ x: 0.2, y: 1.2 }, { x: -1, y: 3 }]);
  const m = d.lives()[1];
  assert.equal(m.topic, '9999/live/shelly/presence/positions');
  assert.equal(m.qos, 0);
  assert.equal(m.retain, false);
  // grid units, mirrored like the cells: x 0.2 → column 7.6, y 1.2 → row 2.4; x -1 → column 10
  assert.deepEqual(pos(m), [[7.6, 2.4], [10, 6]]);
  assert.equal(m.payload.value, 2);
  d.advance(59);
  d.track([{ x: 0, y: 1 }]);
  const n = d.lives().length;
  d.advance(2);
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, n); // the minute is over
  // a new ask goes on
  d.want();
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, n + 2);
});

test('the room empties: an empty list once', () => {
  const d = device();
  d.want(); // an empty list at once: no one there yet
  d.track([{ x: 0, y: 1 }]);
  d.noTrack();
  d.noTrack();
  const l = d.lives();
  assert.equal(l.length, 3);
  assert.deepEqual(l.map((m) => pos(m).length), [0, 1, 0]);
});

test('positions outside the grid are left out', () => {
  const d = device();
  d.want();
  d.track([{ x: 9, y: 1 }, { x: 0, y: 9 }, { x: 0, y: 2 }]);
  assert.deepEqual(pos(d.lives().at(-1)), [[8, 4]]);
});

test('on: always; off: never, even when asked', () => {
  const on = device({ kvs: JSON.stringify({ LIVE: 'on' }) });
  on.track([{ x: 0, y: 1 }]);
  assert.equal(on.lives().length, 1);
  assert.equal(pos(on.lives()[0]).length, 1);
  const off = device({ kvs: JSON.stringify({ LIVE: 'off' }) });
  off.want();
  off.track([{ x: 0, y: 1 }]);
  assert.equal(off.lives().length, 0);
  // not a mode: left as it was
  const bad = device({ kvs: JSON.stringify({ LIVE: 'sometimes' }) });
  assert.equal(JSON.parse(bad.shapes()[0].payload.msg).live_mode, 'auto');
});

test('the shape tells the dashboard the live topic and mode; a change of mode in IoT Open sends it again', () => {
  const store = { heatmap_key: 'test-key', heatmap_server: 'https://lynx.example' };
  const cloud = iotOpen();
  const d = device({ store, cloud });
  let s = JSON.parse(d.shapes()[0].payload.msg);
  assert.deepEqual([s.live, s.live_mode, s.trail_s], ['live/shelly/presence', 'auto', 15]);
  cloud.devices[0].meta['heatmap.trail_s'] = '60';
  d.deviceEvent();
  d.advance(4);
  assert.equal(JSON.parse(d.shapes().at(-1).payload.msg).trail_s, 60);
  cloud.devices[0].meta['heatmap.live'] = 'off';
  d.deviceEvent();
  d.advance(4);
  s = JSON.parse(d.shapes().at(-1).payload.msg);
  assert.equal(s.live_mode, 'off');
  d.want();
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, 0);
});

test('an empty room: an empty list at once on an ask, then every 5 s while asked', () => {
  const d = device();
  d.want();
  assert.equal(d.lives().length, 1);
  assert.deepEqual(pos(d.lives()[0]), []);
  d.advance(12);
  assert.equal(d.lives().length, 3); // at 5 and 10 s
  // someone comes in: positions as they come, no empty lists in between
  d.track([{ x: 0, y: 1 }]);
  const n = d.lives().length;
  d.advance(1);
  d.track([{ x: 0, y: 1 }]);
  d.advance(1);
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, n + 2);
  assert.ok(d.lives().slice(n - 1).every((m) => pos(m).length === 1));
  // the minute ends: nothing more
  d.advance(60);
  const k = d.lives().length;
  d.advance(30);
  assert.equal(d.lives().length, k);
});

test('an ask while someone is there: their positions at once', () => {
  const d = device();
  d.track([{ x: 0.2, y: 1.2 }]);
  d.want();
  assert.deepEqual(pos(d.lives()[0]), [[7.6, 2.4]]);
  // not when the latest positions are old (the radar went quiet)
  const e = device();
  e.track([{ x: 0.2, y: 1.2 }]);
  e.advance(10);
  e.want();
  assert.deepEqual(pos(e.lives()[0]), []);
});

test('on: an empty list every 5 s in an empty room; off: nothing', () => {
  const on = device({ kvs: JSON.stringify({ LIVE: 'on' }) });
  on.advance(11);
  assert.equal(on.lives().length, 3); // at 1 s (nothing sent yet), 6 and 11 s
  const off = device({ kvs: JSON.stringify({ LIVE: 'off' }) });
  off.want();
  off.advance(30);
  assert.equal(off.lives().length, 0);
});

test('an ask right after the room empties gets no positions from before', () => {
  const d = device();
  d.want();
  d.track([{ x: 0, y: 1 }]);
  d.noTrack();
  d.advance(1);
  d.want();
  assert.deepEqual(pos(d.lives().at(-1)), []);
});

test('the live topic drops a leading obj/ from the prefix and keeps any other prefix as it is', () => {
  const d = device({ prefix: '9999/obj/sensor/presence-a1' });
  d.want();
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().at(-1).topic, '9999/live/sensor/presence-a1/positions');
  assert.equal(JSON.parse(d.shapes()[0].payload.msg).live, 'live/sensor/presence-a1');
  const plain = device({ prefix: '9999/shelly/presence' });
  plain.want();
  plain.track([{ x: 0, y: 1 }]);
  assert.equal(plain.lives().at(-1).topic, '9999/live/shelly/presence/positions');
});
