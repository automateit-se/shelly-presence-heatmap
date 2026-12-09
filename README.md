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
- Every hour (`SHAPE_S`, and 10 s after a start) publishes the area's shape: the grid, the cell size, the sensor's place and the
  enabled zones (`PresenceZone` 200 …) with their names, colours and cells.

The grid is the one in the Shelly app: 16 × 16 cells of 0.5 m (8 × 8 m), the sensor in the middle of the top edge.

## Messages

On `<prefix>/cells` and `<prefix>/shape`, where `<prefix>` is the MQTT prefix set on the device:

```json
{"value": 182, "timestamp": 1796900000, "msg": "{\"v\":1,\"g\":[16,16],\"c\":{\"37\":120,\"38\":62}}"}
{"value": 3, "timestamp": 1796900000, "msg": "{\"v\":1,\"g\":[16,16],\"cell\":0.5,\"unit\":\"s\",\"origin\":[8,0],\"zones\":[{\"name\":\"Köksö\",\"color\":\"#f5c400\",\"rects\":[[5,7,9,11]]}]}"}
```

`value` is the seconds in all cells (the period's person-seconds) or the number of zones. In `msg`: `g` columns ×
rows; `c` seconds per cell, index row × 16 + column with row 0 at the sensor, only cells with time; `origin` the
sensor's place in grid lines; a zone rect covers columns c0 … c1-1 and rows r0 … r1-1. The format is described in
the dashboard's README (*heatmap*).

## Set up

**1. An API key.** IoT Open takes the API key as both user and password for MQTT. Use a key of an IoT Open user
that only has the one installation: the key is stored on the device.

**2. MQTT on the device** (its web page, *Settings → MQTT*):

| Field | Value |
|---|---|
| Enable | on |
| Server | `lynx.iotopen.se:8883` |
| Client ID | e.g. the device's name |
| User, Password | the API key in both |
| SSL/TLS | *Default TLS with validation* |
| MQTT prefix | `<client id>/obj/shelly/presence`, e.g. `1234/obj/shelly/presence` (the installation's client id first) |
| RPC status notifications, Generic status update | off (else the device sends all its status to IoT Open) |

The device restarts; *Connected* shows on the MQTT page when it is up. The Home Assistant integration keeps working:
it uses the device's local API, not MQTT.

**3. Protect the device** with a password (*Settings → Authentication*), so the API key cannot be read from the
local network. Give the password to Home Assistant's Shelly integration too.

**4. The script** (*Scripts → Create script*): name it e.g. `heatmap`, paste [heatmap.js](heatmap.js), save, start
it and turn on *Run on startup*. With `DEBUG` on (see *Settings*) its log shows a line per publish.

**5. In IoT Open**, make two functions on the device (or any device): one with `topic_read`
`obj/shelly/presence/cells` (e.g. type `heatmap`, `unit` `s`), one with `obj/shelly/presence/shape` (e.g. type
`heatmap_shape`, `visible` `false`). On the dashboard, give the first one the widget *Värmekarta*; it finds the
shape on the same device by itself.

## Settings

| Setting | Default | |
|---|---|---|
| `PERIOD_S` | 300 | how often the sums are published (seconds) |
| `SHAPE_S` | 3600 | how often the shape is published again (seconds) |
| `MAX_GAP_S` | 5 | the longest time one position counts |
| `LIVE_TRACK_S` | 50 | how often live tracking is asked to keep going |
| `COLS`, `ROWS`, `CELL_M`, `X_MIN` | 16, 16, 0.5, -8 | the grid; `X_MIN` is its left edge in cells from the sensor |
| `DEBUG` | false | a log line per publish |

Set them in the device's KVS, under the key `heatmap`, as a JSON object with the ones to change. They are then kept
when the script is updated. For example every minute, and the shape every 15 minutes:

```
curl --digest -u admin:<device password> -X POST -d '{"id":1,"method":"KVS.Set","params":{"key":"heatmap","value":"{\"PERIOD_S\":60,\"SHAPE_S\":900}"}}' http://<device>/rpc
```

and restart the script (*Scripts*, stop and start). The script reads them when it starts; unknown keys, values of the
wrong type and numbers that are not above 0 (except `X_MIN`) are left out. They can also be changed at the top of the script.

With the sensor in a corner (*Mount position* left or right in the Shelly app) the grid may need to move: positions
outside it are counted in the debug log.

## Tests

```
node --test test/*.test.mjs
```

The tests run the script in a simulated device (`test/sim.mjs`): time per cell, gaps, the grid's edges, MQTT
offline, the zones and live tracking. All ids and topics in them are made up.

## License

MIT
