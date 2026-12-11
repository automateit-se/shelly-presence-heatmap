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
  d.track([{ x: 0.2, y: 1.2 }, { x: -1, y: 3 }]);
  const m = d.lives()[0];
  assert.equal(m.topic, '9999/live/obj/shelly/presence/positions');
  assert.equal(m.qos, 0);
  assert.equal(m.retain, false);
  // grid units, mirrored like the cells: x 0.2 → column 7.6, y 1.2 → row 2.4; x -1 → column 10
  assert.deepEqual(pos(m), [[7.6, 2.4], [10, 6]]);
  assert.equal(m.payload.value, 2);
  d.advance(59);
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, 2);
  d.advance(2);
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, 2); // the minute is over
  // a new ask goes on
  d.want();
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, 3);
});

test('the room empties: an empty list once', () => {
  const d = device();
  d.want();
  d.track([{ x: 0, y: 1 }]);
  d.noTrack();
  d.noTrack();
  const l = d.lives();
  assert.equal(l.length, 2);
  assert.deepEqual(pos(l[1]), []);
});

test('positions outside the grid are left out', () => {
  const d = device();
  d.want();
  d.track([{ x: 9, y: 1 }, { x: 0, y: 9 }, { x: 0, y: 2 }]);
  assert.deepEqual(pos(d.lives()[0]), [[8, 4]]);
});

test('on: always; off: never, even when asked', () => {
  const on = device({ kvs: JSON.stringify({ LIVE: 'on' }) });
  on.track([{ x: 0, y: 1 }]);
  assert.equal(on.lives().length, 1);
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
  assert.deepEqual([s.live, s.live_mode], ['live/obj/shelly/presence', 'auto']);
  cloud.devices[0].meta['heatmap.live'] = 'off';
  d.deviceEvent();
  d.advance(4);
  s = JSON.parse(d.shapes().at(-1).payload.msg);
  assert.equal(s.live_mode, 'off');
  d.want();
  d.track([{ x: 0, y: 1 }]);
  assert.equal(d.lives().length, 0);
});
