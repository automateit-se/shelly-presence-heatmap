import { test } from 'node:test';
import assert from 'node:assert/strict';
import { device, iotOpen } from './sim.mjs';

const store = { 'heatmap_key': 'test-key', 'heatmap_server': 'https://lynx.example' };
const cellsSent = (d) => d.sent.filter((m) => m.topic.endsWith('/cells'));
const gets = (cloud, path) => cloud.requests.filter((r) => r.startsWith('GET ' + path)).length;

test('the first time: makes its device with the settings, and the two functions', () => {
  const cloud = iotOpen();
  const d = device({ store, cloud });
  assert.equal(cloud.devices.length, 1);
  const dev = cloud.devices[0];
  assert.equal(dev.type, 'heatmap');
  assert.equal(dev.installation_id, 77);
  assert.deepEqual(dev.meta, {
    'heatmap.period_s': '300',
    'heatmap.max_gap_s': '5',
    'heatmap.x_min': '-8',
    'heatmap.flip_x': 'true',
    'heatmap.live': 'auto',
    'heatmap.trail_s': '15',
    'heatmap.debug': 'false',
    name: 'Värmekarta Testrum',
    'heatmap.source': 'presence-test01',
  });
  assert.equal(d.kv['heatmap_device'], String(dev.id));
  assert.deepEqual(
    cloud.functions.map((f) => [f.type, f.meta.topic_read, f.meta.device_id, f.meta.name]),
    [
      ['heatmap', 'obj/shelly/presence/cells', String(dev.id), 'Vistelse per ruta Testrum'],
      ['heatmap_shape', 'obj/shelly/presence/shape', String(dev.id), 'Ytans form Testrum'],
    ],
  );
  assert.equal(cloud.functions[0].meta['dashboard.widget'], 'heatmap');
  assert.equal(cloud.functions[1].meta.visible, 'false');
  assert.ok(d.subs['9999/evt/devicex/updated']);
});

test('the next start: finds its device by id and the functions by topic, makes nothing new', () => {
  const cloud = iotOpen();
  const first = device({ store, cloud });
  const before = cloud.requests.length;
  const d = device({ store: { ...store, 'heatmap_device': first.kv['heatmap_device'] }, cloud });
  assert.equal(cloud.devices.length, 1);
  assert.equal(cloud.functions.length, 2);
  assert.ok(cloud.requests.slice(before).every((r) => r.startsWith('GET')));
  assert.equal(gets(cloud, `/devicex/77/${first.kv['heatmap_device']}`), 1);
  assert.equal(d.printed.filter((s) => s.includes('made')).length, 0);
});

test('a setting changed in IoT Open: read on the event, applied, kept in the KVS', () => {
  const cloud = iotOpen();
  const d = device({ store, cloud });
  cloud.devices[0].meta['heatmap.period_s'] = '60';
  cloud.devices[0].meta['heatmap.max_gap_s'] = 'soon'; // not a number: left as it was
  // three events at once (a save may change several things): one read, 3 s after the last
  d.deviceEvent();
  d.advance(1);
  d.deviceEvent();
  d.deviceEvent();
  const reads = gets(cloud, '/devicex/77/');
  d.advance(2.5);
  assert.equal(gets(cloud, '/devicex/77/'), reads);
  d.advance(1);
  assert.equal(gets(cloud, '/devicex/77/'), reads + 1);
  assert.deepEqual(JSON.parse(d.kv.heatmap), { PERIOD_S: 60, MAX_GAP_S: 5, X_MIN: -8, FLIP_X: true, LIVE: 'auto', TRAIL_S: 15, DEBUG: false });
  // the sums now every minute
  d.track([{ x: 0, y: 1 }]);
  d.advance(2);
  d.track([{ x: 0, y: 1 }]);
  d.advance(60);
  assert.equal(cellsSent(d).length, 1);
  assert.equal(cellsSent(d)[0].payload.value, 2);
  d.advance(60);
  assert.equal(cellsSent(d).length, 2);
});

test('IoT Open cannot be reached: the KVS settings are used, and it tries again on reconnect', () => {
  const cloud = iotOpen({ down: true });
  const d = device({ store: { ...store, heatmap: JSON.stringify({ PERIOD_S: 120 }) }, cloud });
  assert.ok(d.printed.some((s) => s.includes('IoT Open: no answer') && s.includes('settings from before')));
  d.advance(120);
  assert.equal(cellsSent(d).length, 1);
  cloud.down = false;
  d.reconnect();
  assert.equal(cloud.devices.length, 1);
  assert.equal(cloud.devices[0].meta['heatmap.period_s'], '120'); // made with the settings in use
});

test('its device was removed in IoT Open: found again by source, else made again', () => {
  const cloud = iotOpen();
  const d = device({ store: { ...store, 'heatmap_device': '4242' }, cloud });
  assert.equal(cloud.devices.length, 1);
  assert.equal(d.kv['heatmap_device'], String(cloud.devices[0].id));
});

test('a key without the installation of the prefix says so', () => {
  const cloud = iotOpen();
  const d = device({ prefix: '5555/obj/shelly/presence', store, cloud });
  assert.ok(d.printed.some((s) => s.includes('no installation with client id 5555')));
  assert.equal(cloud.devices.length, 0);
});

test('a wrong key: the answer is reported, nothing is made', () => {
  const cloud = iotOpen();
  const d = device({ store: { ...store, 'heatmap_key': 'wrong' }, cloud });
  assert.ok(d.printed.some((s) => s.includes('IoT Open: 401')));
  assert.equal(cloud.devices.length, 0);
});

test('without a key: no requests, KVS settings only', () => {
  const cloud = iotOpen();
  device({ store: { 'heatmap_server': 'https://lynx.example' }, cloud });
  assert.equal(cloud.requests.length, 0);
});

test('mirroring switched off in IoT Open: the shape is sent again, mirrored back', () => {
  const cloud = iotOpen();
  const d = device({ store, cloud, zones: { 200: { name: 'Ö', enable: true, color: [1, 2, 3], area: [[-3, 7, 1, 11]] } } });
  const shapes = () => d.sent.filter((m) => m.topic.endsWith('/shape'));
  assert.equal(shapes().length, 1);
  assert.deepEqual(JSON.parse(shapes()[0].payload.msg).zones[0].rects, [[11, 7, 7, 11]]);
  cloud.devices[0].meta['heatmap.flip_x'] = 'false';
  d.deviceEvent();
  d.advance(4);
  assert.equal(shapes().length, 2);
  assert.deepEqual(JSON.parse(shapes()[1].payload.msg).zones[0].rects, [[5, 7, 9, 11]]);
});
