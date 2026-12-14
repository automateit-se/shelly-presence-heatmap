# Shelly Presence heat map for IoT Open

A script for the **Shelly Presence Gen4** (mmWave radar) that measures how long people spend in each 0.5 × 0.5 m
cell of the room, and publishes the sums to [IoT Open](https://iotopen.se) over the device's own MQTT. The
[IoT Open Dashboard](https://github.com/automateit-se/iotopen-dashboard)'s heat map widget (*Värmekarta*, 0.28.0 or
later) shows them, with the zones set up in the Shelly app.

The heat map format is not tied to Shelly: other radars, lidar or a camera can publish the same
two messages. This script is a simple way to try it.

## What it does

- Keeps the radar's **live tracking** going (`Presence.LiveTrack`) and takes everyone's position from its `track`
  events (x across and y away from the sensor, in metres).
- Adds, for each position, the time since the previous one to the cell it is in: at most 5 s, so a pause in the
  events does not count as a long stay, and nothing after `no_track` (the room is empty).
- Every 5 minutes (`PERIOD_S`) publishes the sums, then starts over. Only sums leave the device: no positions and no times of
  single visits.
- Publishes the area's shape when it connects and whenever it changes: the grid, the cell size, the sensor's place
  and the enabled zones (`PresenceZone` 200 …) with their names, colours and cells. The device counts its
  configuration changes (`cfg_rev`, a local lookup the script checks every 10 s) and reports a changed zone at once
  (`config_changed`); the script then reads the zones and sends the shape only if it differs from the one last sent.
  IoT Open keeps the latest message, so nothing is sent while nothing changes; a shape that could not be sent (MQTT
  down) is sent when MQTT is back.
- **Live** (on request by default): sends everyone's position in real time on `<client id>/live/<base>/positions` (`<base>` is
  the prefix after the client id, without a leading `obj/`: `1234/obj/shelly/presence` gives `1234/live/shelly/presence`), about once a second, and an empty list when the room empties. It answers an ask
  at once (with an empty list if no one is there: the radar is quiet in an empty room), and sends an empty list every
  5 s while the room stays empty, so the dashboard can tell an empty room from a sensor that does not answer. IoT Open passes
  `live/…` on to the subscribers without keeping it (no log, no latest value), so the positions are never stored. With
  `heatmap.live` `auto` the dashboard's *● Live* asks on `<client id>/live/<base>/want` and the script sends for a minute after each
  ask; `on` sends all the time; `off` never (e.g. where positions in real time are not wanted).
- With an API key, makes its own device and two functions in IoT Open the first time, and takes its settings (how
  often it publishes, among others) from the device's metadata: change them there and the script follows at once.

The grid is the one in the Shelly app: 16 × 16 cells of 0.5 m (8 × 8 m), the sensor in the middle of the top edge.

## Messages

On `<prefix>/cells` and `<prefix>/shape`, where `<prefix>` is the MQTT prefix set on the device:

```json
{"value": 182, "timestamp": 1796900000, "msg": "{\"v\":1,\"g\":[16,16],\"c\":{\"37\":120,\"38\":62}}"}
{"value": 3, "timestamp": 1796900000, "msg": "{\"v\":1,\"g\":[16,16],\"cell\":0.5,\"unit\":\"s\",\"origin\":[8,0],\"zones\":[{\"name\":\"Köksö\",\"color\":\"#f5c400\",\"rects\":[[5,7,9,11]]}]}"}
```

`value` is the seconds in all cells (the period's person-seconds) or the number of zones; the cells in `c` always add
up to it. Each cell is rounded to whole seconds, and what rounding leaves is carried over to the next period, so
short visits are counted once they add up. In `msg`: `g` columns ×
rows; `c` seconds per cell, index row × 16 + column with row 0 at the sensor, only cells with time; `origin` the
sensor's place in grid lines; a zone rect covers columns c0 … c1-1 and rows r0 … r1-1. The format is described in
the dashboard's README (*heatmap*).

## Set up

**1. An API key.** IoT Open takes the API key as the password for MQTT (the user name can be anything), and the
script uses it for IoT Open's REST API too, to make its device and functions and read its settings. Use a key of an IoT Open user that only
has the one installation, with the right to create and change devices and functions in it: the key is stored on the
device.

**2. MQTT on the device** (its web page, *Settings → MQTT*):

| Field | Value |
|---|---|
| Enable | on |
| Server | `lynx.iotopen.se:8883` |
| Client ID | e.g. the device's name |
| Username | anything, e.g. `Shelly` |
| Password | the API key |
| SSL/TLS | *Default TLS with validation* |
| MQTT prefix | `<client id>/obj/shelly/<name>`, e.g. `1234/obj/shelly/presence-a1b2c3` (the installation's client id first; a name of its own per sensor, and not under `obj/ha/`, where a Home Assistant bridge publishes) |
| Enable 'MQTT Control', Enable RPC over MQTT | off: else anyone who may publish in the installation can control the device, or call its API (and read the API key from its KVS) |
| RPC status notifications, Generic status update | off (else the device sends all its status to IoT Open) |

![The MQTT settings of a Shelly Presence Gen4 filled in as above](docs/mqtt-settings.png)

*An example with a made-up client id (1234) and device; the password is the API key.*

The device restarts; *Connected* shows on the MQTT page when it is up. The Home Assistant integration keeps working:
it uses the device's local API, not MQTT.

**3. Protect the device** with a password (*Settings → Authentication*), so the API key cannot be read from the
local network. Do this before step 4. Give the password to Home Assistant's Shelly integration too.

**4. The API key for the script**, in the device's KVS (the script cannot read the MQTT password).

The KVS (key-value store) is a small store on the Shelly device itself: named values (a key, e.g. `heatmap_key`, and
its value; keys cannot contain dots) that are kept when the device restarts and when the script is updated or replaced, and that scripts can
read. Anyone who can reach the device's API can read it, which is why step 3 matters.

The simplest way to put the key there is a one-time script in the device's web page (the browser handles the
device's login):

1. *Scripts → Create script*, name it e.g. `setkey`, and paste this line with the API key in place of `<API key>`:

   ```js
   Shelly.call('KVS.Set', { key: 'heatmap_key', value: '<API key>' }, function (r, e, m) { print(e ? 'error: ' + m : 'saved, rev ' + r.rev); });
   ```

2. *Save* and *Start*: its log says `saved, rev …`.
3. Stop the script and **delete it**, so the key is not left in its code.

`KVS.List` lists the keys without their values; `KVS.Delete` with `{"key":"…"}` removes one.

Do not send the key from a computer with `curl` or similar to the device's local API: the device answers over plain
HTTP, so the key would cross the network unencrypted (its digest login protects the password, not the request), and
it would be left in the shell's history. If a key may have been exposed (sent like that, or copied out of a debug
log), make a new one in IoT Open, put it on the device and delete the old one.

**5. The script** (*Scripts → Create script*): name it e.g. `heatmap`, paste [heatmap.js](heatmap.js), save, start
it and turn on *Run on startup*. The first time it makes, in the installation whose client id begins the MQTT prefix:

- a device *Värmekarta &lt;device name&gt;* (type `heatmap`, `heatmap.source` = the Shelly's id) with the settings
  as metadata, and
- two functions on it: *Vistelse per ruta &lt;device name&gt;* (`<prefix>/cells`, type `heatmap`, with the dashboard
  widget *Värmekarta*) and *Ytans form &lt;device name&gt;* (`<prefix>/shape`, type `heatmap_shape`, hidden).

Its log says what it made. The device's id is kept in the KVS (`heatmap_device`); the functions are found again by
their topics, so a function removed in IoT Open is made again at the next start.

## Settings

| Metadata on the device | Setting | Default | |
|---|---|---|---|
| `heatmap.period_s` | `PERIOD_S` | 300 | how often the sums are published (seconds) |
| `heatmap.max_gap_s` | `MAX_GAP_S` | 5 | the longest time one position counts |
| `heatmap.x_min` | `X_MIN` | -8 | the grid's left edge in cells from the sensor |
| `heatmap.live` | `LIVE` | auto | positions in real time on `live/…`: `auto` (on request), `on` (always) or `off` (never) |
| `heatmap.trail_s` | `TRAIL_S` | 15 | how long the dashboard's *● Live* keeps the trail of a person as a fading line (seconds, at most 600); the widget can override it |
| `heatmap.flip_x` | `FLIP_X` | true | mirror x: the sensor counts x the other way than the Shelly app draws it, so this makes the map and its zones look like the app (`true` or `false`) |
| `heatmap.debug` | `DEBUG` | false | a log line per publish (`true` or `false`) |
| | `LIVE_TRACK_S` | 50 | how often live tracking is asked to keep going |
| | `COLS`, `ROWS`, `CELL_M` | 16, 16, 0.5 | the grid |

**Change them on the device in IoT Open** (its metadata, in IoT Open or the dashboard). IoT Open announces a changed
device on `<client id>/evt/devicex/updated`; the script then reads its device again (3 s after the last such event,
since a save can change several things, but at most 30 s after the first, and once more if a change comes while it
reads) and takes the new settings at once, without a restart. The event says
nothing about which device changed, so any device change makes the script read its own; that is one small request.
Values that are not valid are left as they were: not a number, or outside the range below.

| Setting | Allowed |
|---|---|
| `PERIOD_S` | 10-86400, whole seconds |
| `MAX_GAP_S` | 0.1-60 |
| `LIVE_TRACK_S` | 5-600, whole seconds |
| `COLS`, `ROWS` | 1-64, whole |
| `CELL_M` | 0.1-5 |
| `X_MIN` | -64 to 64, whole |
| `TRAIL_S` | 1-600, whole seconds |

When the grid changes (`heatmap.x_min` or `heatmap.flip_x`), the time counted so far belongs to the old grid: the
script publishes it at once and starts a new period. If MQTT is down then, that time is dropped rather than mixed
with the new grid.

The settings in use, all of them, are kept in the KVS (`heatmap`), so a start without IoT Open uses the latest ones,
including a grid set only in the KVS. Without an API
key in the KVS the script does not use IoT Open's REST API at all: the settings are then the KVS's `heatmap`, a JSON
object (e.g. `{"PERIOD_S":60}`, set like the key above and read at start), or the top of the script.

| KVS key | |
|---|---|
| `heatmap_key` | the IoT Open API key |
| `heatmap` | the settings in use (JSON) |
| `heatmap_device` | the id of the script's device in IoT Open |
| `heatmap_server` | another IoT Open server, e.g. `https://lynx.example.com` (default `https://lynx.iotopen.se`) |

**The device's debug log** (its web page, the console under a script with *Only script logs* off, after *Enable*)
shows every `HTTP.Request` the script makes, with the API key in its header: the firmware logs it, not the script.
Turn the debug log off again when done, keep it off in daily use, and take the key out of anything copied from it.

If IoT Open cannot be reached, the script says so in its log and goes on with the settings it has; it asks again
when MQTT connects, since events sent while it was down are not kept.

With the sensor in a corner (*Mount position* left or right in the Shelly app) the grid may need to move
(`heatmap.x_min`): positions outside it are counted in the debug log.

## Tests

```
node --test test/*.test.mjs
```

The tests run the script in a simulated device with a small simulated IoT Open (`test/sim.mjs`): time per cell,
gaps, the grid's edges, rounding, objects without a position, MQTT offline or not taking a message, the zones, live tracking, settings from the KVS, and the device and functions
made in IoT Open, settings read from its metadata and followed on its events (also while a read is going on), a grid changed during a
period, settings out of range, IoT Open down, a removed device, a key
without the installation and a wrong key. All ids, keys and topics in them are made up.

## License

MIT
