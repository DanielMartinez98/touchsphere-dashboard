# Avatar lab

Films the 3D avatar (`client/src/components/Avatar/`) as contact sheets and
numeric motion traces, on a machine with no GPU, screen or sound.

- `client/avatar-lab.html` + `client/src/lab/avatarLab.tsx`: a dev-only page
  with nothing but the avatar on grey, and `window.__lab` to drive it. Vite's
  dev server serves it; it is not a build input, so it is never in `dist`.
- `film.mjs`: opens that page in headless Chromium (Playwright, installed
  globally; no npm install here), steps its clock one 30 fps frame at a time
  and writes the sheets and traces.

The model (`client/public/miku-nt.vrm`) is licensed and git-ignored. It must be
on the machine; never commit it.

## Run

```bash
cd client && npm run dev            # leave running (http://localhost:5173)

# from the repo root, in another shell
node scripts/avatar-lab/film.mjs --gesture wave --trace
node scripts/avatar-lab/film.mjs --gesture wave,peace          # one shot each
node scripts/avatar-lab/film.mjs --all-gestures --trace        # every gesture in motions/ (cues and flourishes)
node scripts/avatar-lab/film.mjs --gesture yawnL --trace        # any gesture mirrored: its name plus L
node scripts/avatar-lab/film.mjs --state idle --seconds 6      # idle | listen | speak | rest
node scripts/avatar-lab/film.mjs --state idle --seconds 40     # long enough for an idle flourish
node scripts/avatar-lab/film.mjs --transition idle,speak,listen,idle   # 2 s in each
node scripts/avatar-lab/film.mjs --sequence wave,peace,jump    # fired 0.8 s apart
```

Options: `--out DIR` (default `/tmp/avatar-lab`), `--frames N` (sheet columns,
10), `--views front,three,side,back,cam` (`cam` is the dashboard's own camera, which shows a gesture's camera move) (default the first three: 0, 0.6 and
1.5708 rad), `--trace`, `--url`, `--seed N`, `--cell PX` (cell width, 240),
`--size WxH` (480x720), `--zoom Z` (0.8; lower if a jump leaves the frame).
`--quality light` films the light render profile a slow GPU gets (the kiosk's Pi).
`--offset Y` slides the framing up by Y frame heights (a face close-up is
`--zoom 3.4 --offset 1.3`), `--in STATE` plays a `--gesture` in that state
(talking gestures: `--in speak`), and `--from T` starts the sheet's columns T
seconds into the shot. In the `listen` state the mic level follows a speech
envelope with pauses, so the nods that answer a speaker's pause can be filmed.
Shot flags can be mixed in one run.

Each shot writes `<shot>.jpg`: one row per view, columns evenly spaced over the
shot, each cell labelled with its time. `t = 0` is the first filmed frame,
after 1.5 s of settling that is not filmed. A gesture is fired at `t = 0` and
filmed for its duration plus 1 s. `speak` drives the mouth with a made-up
syllable envelope (no audio), which is what sets off talking gestures.

Every shot runs in a fresh page with the clock at zero and `Math.random`
seeded, so the same command gives the same sheet and the same numbers.
Frames that are not on the sheet are animated but not drawn, so a shot takes about
five seconds.

## The trace

`--trace` writes `<shot>.trace.json`: `frames[]` holds, for every 30 fps frame,
`t` and the world position `[x, y, z]` in metres of `head`, `chest`, `hips`,
`shoulderL/R` (upper-arm joint), `elbowL/R`, `handL/R` (wrist), `tipL/R` (last
index-finger bone), `kneeL/R`, `footL/R` (ankle), plus `rootY` and `rootYaw` of
the whole model. L and R are the character's own. `summary` holds what is
printed:

| Line | Meaning | Reading it |
| --- | --- | --- |
| peak speed | Fastest a wrist, the head or the hips moved, in m/s, and when | A relaxed gesture peaks around 1–2.5 m/s at the wrist; much more looks thrown |
| peak accel | Largest change of velocity between two frames, in m/s² | A spike far above the rest of the shot is a pop or a hard stop (no ease) |
| largest one-frame jump | The most any traced bone moved in 1/30 s, in cm | Fingertips reach ~10 cm in a quick gesture; an elbow or a foot doing that is a snap |
| foot slid | Horizontal distance an ankle travelled while within 2 cm of its lowest height in the shot | Planted feet read 0; anything over a few cm is skating. A turn of the whole body counts |
| off the floor | Seconds the ankle was more than 2 cm up | Jumps and steps |
| lowest hand | Lowest wrist height in the shot | Below about hip height (0.9 m on this model) the arm is hanging straight or reaching down |
| HAND THROUGH BODY? | A wrist came within 6 cm of the line from hips to chest, below chest height | Rough: says where to look on the sheet, not that it clipped |

Positions are of joints, so a pure rotation (a nod, a head shake, a wrist
twist) shows only in the bones further out, and the head in a nod barely
registers. Look at the sheet for those.

## `window.__lab`

`ready` (promise) / `isReady`, `gestures()` → `{name: seconds}`,
`gesture(name)`, `face(name)`, `set({mode, listening, speaking, volume})`,
`view(yaw)`, `mouth(level | null)`, `bones()`; for the script: `freeze()`,
`tick(draw)`, `snap(yaw, row, col, label)`, `sheetBegin()`, `sheetEnd()`.
Open `http://localhost:5173/avatar-lab.html?w=480&h=720&seed=1` in a browser
and call them from the console to try a cue by hand.
