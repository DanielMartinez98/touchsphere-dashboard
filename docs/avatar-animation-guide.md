# Avatar animation guide

How Miku should move, and how to check that she does. Written for the procedural rig in
`client/src/components/Avatar/` (`motions.ts`, `rig.ts`, `Avatar.tsx`): poses are flat records of
numbers, gestures are a few keyed poses, and everything else is added on top.

Numbers are in seconds, with frames at 30 fps in brackets. **[S]** means the number comes from a
source in the list at the end. **[RoT]** means it is an animator's rule of thumb that we could not
tie to a source: treat it as a starting value and tune by eye.

## 1. The ten rules that matter most

1. **Nothing starts or stops at once, and nothing stops dead.** Every channel eases out of its old
   value and settles into its new one. A move ends with a small overshoot and a settle
   (5–15% past the pose, back within 0.2–0.4 s) [RoT], then keeps drifting (a moving hold).
2. **Anticipate every big move.** Before the stroke, go the other way first: 10–20% of the
   stroke's distance, for 0.1–0.25 s (3–8 f) [RoT]. A jump crouches, a wave dips the hand and
   shoulder, a turn winds back. Small beats and nods need none.
3. **Parts arrive in order, not together.** The body leads, then upper arm, forearm, hand, fingers;
   each joint lags the one before by 1–2 frames at film rate, about 40–80 ms, more for heavier or
   looser parts [S: Animation Mentor]. Hair, skirt and tie arrive last and overshoot most.
4. **Hands travel on arcs, never straight lines.** A straight blend between two hand targets cuts
   through the body and reads as a robot. Bow the path outward and let the wrist drag behind.
5. **Fast in the middle, held at the ends.** Anime timing: spend 2–5 frames getting to a pose and
   8+ frames holding it [RoT]. Gestures that drift in over half a second look floaty.
6. **Never twin.** Left and right must differ in every held pose: different hand height (≥5% of an
   arm length), different timing (one side 2–4 frames late), head tilted, weight on one leg [RoT].
   Thomas and Johnston name mirrored "twins" as lifeless [S: 12 principles].
7. **Weight lives in the hips and feet.** Feet stay planted unless the gesture lifts them. Hips
   shift over the standing leg; shoulders tilt the opposite way to the hips (contrapposto). A jump
   obeys gravity: time in the air is `2·√(2h/g)`, so an 11 cm hop lasts 0.30 s, not 0.45 s.
8. **Eyes first, then head, then body.** A look starts with the eyes; the head starts 25–40 ms
   later [S: eye-head review] (animators stretch this to 2–4 f so it reads [RoT]); the chest
   follows the head by another 2–4 f [RoT]. Blink on any large gaze shift or head turn [RoT].
9. **Gesture on the stress.** The stroke of a talking gesture lands on the stressed syllable: 83%
   of strokes overlap a pitch-accented syllable [S: Shattuck-Hufnagel & Ren]. Prepare before the
   word, hit on it, hold, then retract.
10. **No bare sine loops.** A single sine is spotted as a machine in a few seconds. Use events
    (shift weight, hold, shift back), layer noise, vary amplitude and period ±20–30% [RoT], and
    make repeated cycles decay.

## 2. The twelve principles, ranked for a standing, talking character

Definitions follow Thomas and Johnston as summarised in [S: 12 principles].

| Principle | Weight here | What it means in a pose-keyframe system |
|---|---|---|
| Follow through and overlapping action | Highest | Per-channel delays and springs; loose parts (hair, skirt, tie, fingers, head) keep going after the body stops, overshoot and damp out. |
| Slow in and slow out | Highest | Ease every channel; never start at full speed (a plain exponential lerp does) and never stop at full speed. |
| Anticipation | High | An extra key, opposite the stroke, before any move bigger than a beat. |
| Arcs | High | Curve the hand path between keys; move rotations, not positions, where possible. |
| Timing | High | Frame counts decide weight and mood: fewer frames = lighter and snappier, more = heavier or calmer. Set durations per gesture on purpose. |
| Staging | High | One idea at a time, readable as a silhouette: hands clear of the torso outline, gesture on the side of open space, face unobstructed. |
| Solid drawing (no twins) | High | Asymmetric poses, a clear line of action (one curve from foot through spine to head), weight on one leg. |
| Secondary action | Medium | Breathing, blinks, fingers, head tilt support the main action and never compete with it: damp them while a gesture's stroke plays. |
| Exaggeration | Medium | Push poses 10–30% beyond "natural" [RoT]: bigger head tilt, wider arm, deeper crouch. A 720 px tall figure at arm's length loses subtle motion. |
| Appeal | Medium | Cute-idol vocabulary: tilts, open palms, pigeon-toed feet, hands near the face. Clean curves, no broken wrists. |
| Pose to pose | Built in | This is our system. Its weakness is even, mechanical in-betweens; the springs and offsets below are the cure. |
| Squash and stretch | Low | A rigid VRM cannot squash. Fake it with posture: crouch = squash, toes and arms extended = stretch. |

"Moving hold": a held pose is never frozen. Keep breathing and 1–2% drift alive under every hold
[S: 12 principles; amount RoT].

## 3. Realtime practice

### Springs instead of eases
A critically damped spring gives slow in and slow out with one parameter, keeps velocity continuous
when the goal changes mid-move, and is exact at any frame rate [S: Spring-It-On]:

```ts
// x, v: state. g: goal. halflife in seconds.
const y = (4 * 0.69314718056) / (halflife + 1e-5) / 2
const j0 = x - g, j1 = v + j0 * y, e = Math.exp(-y * dt)
x = e * (j0 + j1 * dt) + g
v = e * (v - j1 * y * dt)
```

For overshoot, use the under-damped form (also in [S: Spring-It-On]) or t3ssel8r's second-order
system with three knobs: frequency `f`, damping `ζ`, initial response `r` [S: t3ssel8r via
Hackaday; the reading of `r` below is from the video and was not re-checked]. `r = 0` eases in,
`r > 1` overshoots the goal, `r < 0` moves the wrong way first, which is free anticipation.

Overshoot for a step change is `exp(−π·ζ / √(1−ζ²))` (standard second-order result):

| ζ | Overshoot | Use for [RoT] |
|---|---|---|
| 1.0 | 0% | Hips, feet, gaze target, anything that must not wobble |
| 0.8 | 1.5% | Spine, chest, upper arms |
| 0.7 | 4.6% | Hands, head on a normal gesture |
| 0.6 | 9.5% | Hands on a snappy "idol" pose, head on a nod |
| 0.5 | 16% | Fingers, cheer, cartoon accents only |

Settling time is about `4 / (ζ·2π·f)`: `f = 3 Hz, ζ = 0.6` settles in 0.35 s; `f = 2 Hz, ζ = 0.7`
in 0.45 s. Starting values [RoT]: body 1.5–2 Hz, arms 2.5–3.5 Hz, head 3–4 Hz, fingers 4–6 Hz.
Half-lives for critically damped channels [RoT]: stance change 0.12–0.18 s, gaze head-follow 0.08–
0.12 s, expression 0.06–0.10 s.

### Cutting between motions
A crossfade from a frozen pose throws away velocity, so the body visibly brakes and restarts.
Inertialization fixes it: at the cut, record the difference between the old output and the new
motion (and its velocity), then decay that offset to zero and add it on top of the new motion
[S: Bollo; S: Spring-It-On]. Decay half-life 0.08–0.12 s [RoT]. The new motion plays at full
weight from frame one, so its timing is never smeared.

### Successive breaking of joints
Root to tip, each joint starts and stops later than its parent. Offsets per joint: 1–2 frames at
film rate (≈40–80 ms); the tip's peak comes a few frames after the base stops; drag is largest
where the base moves fastest [S: Animation Mentor]. For our arm [RoT]: chest 0, shoulder/upper arm
+30 ms, hand target +60 ms, wrist flex +100 ms, fingers +140 ms. On a wave or shake, the wrist
runs about a quarter cycle behind the forearm. Scale outer joints' swing down so they do not flail.

### Posture
- **Line of action:** one C or S curve from the planted foot to the head. Split a lean across
  spine, chest, neck and head (roughly 30/30/15/25%) [RoT] instead of bending at one joint.
- **Contrapposto:** weight on one leg; that hip is higher, the shoulders tilt the other way, the
  head tilts back toward level. Hip sideways shift 1.5–3% of height, hip roll 3–5°, shoulders
  2–3° opposite [RoT]. Never rest with the hips dead centre.
- **Counterbalance:** when the torso bends forward, the hips go back (a bow of 25° wants the hips
  2–4% of height back) [RoT]; when an arm goes out to one side, the chest leans slightly away.

### Idle
- **Breathing:** adults at rest breathe 12–18 times a minute [S: respiratory rate], so one cycle
  every 3.3–5 s. Chest pitch about 1°, shoulders rising a few millimetres [RoT]. Inhale is a
  little shorter than exhale (about 40/60), with a short pause after the exhale [RoT]; a pure
  sine misses this.
- **Weight shifts are events:** stand on one leg for 6–20 s, shift across in 0.6–1.0 s with a small
  overshoot, hold again [RoT]. A slow continuous sine spends most of its time passing through the
  symmetric centre, which is the worst pose.
- **Fidgets:** one small one every 8–20 s (head tilt, glance, finger curl, shoulder roll), a larger
  flourish every 20–40 s [RoT]. Never the same one twice in a row.
- **Layering:** sum two or three slow noise sources at unrelated periods for drift; keep amplitudes
  under what a gesture uses so idle never reads as a gesture.

## 4. Gestures with speech

Phases, after Kendon and McNeill [S: Madeo et al.]: **preparation** (hand moves to where the stroke
begins) → **pre-stroke hold** → **stroke** (the meaningful, effortful part; the only obligatory
phase) → **post-stroke hold** → **retraction** to rest. Several strokes can share one excursion
before retracting. Beats have only two phases (down/up or in/out).

| Fact | Number |
|---|---|
| Strokes overlapping a pitch-accented syllable | 83% [S: Shattuck-Hufnagel & Ren] |
| Gap between strokes in a run | 0.87–1.12 s, shortest for beat-like runs [S: same] |
| Start of a pointing gesture to its apex | 0.60–0.73 s [S: Chu & Hagoort] |
| Preparation | 0.25–0.5 s (8–15 f) [RoT] |
| Stroke | 0.15–0.35 s (5–10 f); a beat 0.1–0.2 s down, 0.2–0.3 s back [RoT] |
| Post-stroke hold | 0.3–1.5 s, to the end of the phrase [RoT] |
| Retraction | 0.4–0.8 s, slower than the preparation [RoT] |

Rules:
- Start the preparation early enough that the stroke **lands on** the stressed word, never after it.
  With cue timing only per sentence chunk, start the preparation at the chunk start and release the
  stroke on the first strong audio accent.
- Gesture space: most talking gestures sit in front of the torso between waist and shoulders;
  bigger or more emotional ones go out to the sides and above the shoulder [S: McNeill's gesture
  space, as general background; no figures verified]. Keep hands off the face while the mouth moves.
- Amount: one gesture per clause at most, and not on every clause. A stroke about every 1–3 s while
  talking is lively; continuous hand motion is noise [RoT].
- Beats come from the audio, not a clock: trigger on the level's rise above its slow average, move
  hand and head down together, hand 1–2 f after the head [RoT].
- Hold through the phrase, with a moving hold. Retract only when the phrase ends or the next
  gesture prepares; go from hold to the next preparation directly, without visiting rest.

Listening [S: Włodarczak et al.; S: Blomsma et al.]:
- 81.5% of listeners' head gestures are nods, and 75–86% of those have more than one cycle.
- Each extra nod cycle adds about 0.32 s, so about 3 Hz. Cycles get smaller: 100%, 60%, 35% [RoT].
- Nod size averages 6° (3–10° across people). Start with the downstroke.
- Listeners give feedback 6–12 times a minute, mostly at the speaker's pauses, and spend about 17%
  of the time moving the head. A nod starts about 0.2 s before any spoken "mm-hm".
- So: nod when the user's volume drops after a run of speech, not on a timer. Head tilt of 5–10°
  held while listening, changed every 5–10 s [RoT].

## 5. Eyes and face

**Saccades** [S: Eyes Alive]. Eye darts are fast: `25 ms + 2.4 ms per degree`, so a 10° dart takes
about 50 ms (1–2 f). Set the eye target instantly; never ease the eyes over several frames.
- Size: 90% are under 15°; mean 14–16°; cap at about 25°. Small ones are the most common.
- Direction: left/right and up/down each happen more than twice as often as diagonals.
- While talking: look at the user for 3.1 s on average (very variable), then away for 0.9 s.
- While listening: look at the user for 7.9 s on average, away for only 0.4 s.
- Speakers look at the listener about 41% of the time, listeners at the speaker about 75%
  (Argyle and Cook, cited in [S: Eyes Alive]). So she looks away **more** when she talks.
- Always return to the user after a look-away. Random offsets that never come home read as a
  wandering, dead stare. Micro-darts of 1–3° every 0.5–1.5 s keep a held gaze alive [RoT].

**Eyes, head, body** [S: eye-head review]. The eyes move first; the head follows 25–40 ms later.
The head only joins for shifts above about 20–25°; below that the eyes go alone. Eyes rarely sit
more than 35° off centre, so after a big shift the head keeps turning and the eyes drift back to
centre. For thinking: eyes up and to one side first, head tilt 3–5 f later, hold, and come back
eyes first [RoT].

**Blinks.**
- Rate: about 17 a minute at rest, 23–26 while talking, 4–5 while reading or staring at something;
  listening is about the same as rest [S: Brych et al., citing Bentivoglio]. So one every 3.5 s
  idle and listening, every 2.3–2.6 s talking, with wide random spread.
- Shape: 100–150 ms in total [S: Blink]; the lid closes 40–47% faster than it opens
  [S: Sforza et al.]. At 30 fps: 1–2 f down, 1 f shut, 2–3 f up.
- Placement [RoT]: blink at the start of any gaze shift over 15–20° and any head turn; at the end
  of a sentence; when a thought "lands". Do not blink in the middle of a stroke. A double blink
  now and then is natural.
- Lower lids and brows move with a blink on models that have the morphs; a blink at 100% lid with
  nothing else looks like a shutter.

**Lip-sync for an anime mouth** [RoT].
- Read is carried by open/closed timing, not exact vowels. Close the mouth fully on silences and
  on gaps longer than about 80 ms; a mouth that hovers half open looks like mumbling.
- Open fast (1–2 f), close a little slower (2–3 f). Lead the audio by 1–2 f rather than lag it:
  late mouths look wrong, slightly early ones do not.
- Cap vowel weights at 70–85% while an expression is on, so a smile plus "aa" cannot break the mesh.
- Do not change viseme more than about every 60–80 ms; flicker reads as noise.

**Expressions** [RoT]. Onset 0.15–0.3 s, hold 1–4 s, offset 0.4–0.8 s: faces arrive quicker than
they leave. Start the face 3–6 f **before** the body gesture it belongs to. Never hold a full
expression perfectly static: breathe it ±5–10%. Do not cut from one strong face to another; pass
through neutral or cross over 0.2 s. Eyes smile first (lids), mouth follows by 1–2 f.

## 6. Anime and VTuber specifics

- **Snap and hold:** fast transitions (3–6 f), strong holds (10–40 f), a settle after every snap.
  Limited animation holds poses on purpose; the hold is where the audience reads the drawing [RoT].
- **Silhouette:** check each key pose as a black shape. Arms must open a gap from the torso;
  a peace sign goes beside the face, not in front of it; twin-tails should frame, not hide, a hand.
- **Idol vocabulary:** head tilt 8–15°, hand near the cheek or chin, open palm waves at head
  height, hip pop with the opposite shoulder dropped, toes turned in, a bounce on the beat,
  wink with a small head dip toward the winking side [RoT].
- **Spring bones** (hair, skirt, tie). Each joint has stiffness (pull back to the rest shape), drag
  (how fast motion dies), gravity power and direction, and a hit radius for colliders
  [S: VRM spring bone]. Tuning by eye [RoT]:
  - Long twin-tails: low stiffness, drag 0.2–0.4, gravity 0.1–0.3. They should start 3–5 f after
    the head, swing 10–20% past, and settle in 0.6–1.2 s with one or two visible swings.
  - Fringe and short strands: high stiffness, drag 0.4–0.6, gravity near 0. One small overshoot.
  - Skirt: medium stiffness, drag 0.4–0.6, colliders on the thighs so it never passes through legs.
  - Tie: between fringe and tails; settles in about 0.4 s.
  - Stiffness should fall and drag stay level from root to tip, so the tip whips and the root holds.
  - Too little drag = endless wobble; too much = hair frozen in mid-air. Clamp the physics step
    (we do) and reset the springs after a teleport or a 360° turn started from rest.
- **Artefacts to hunt:**
  - *Foot sliding:* any hips or root move while the feet are meant to be planted. A turn on the
    spot must step or hop; a rotating root with planted feet is a turntable.
  - *Hand through body:* straight blends between keys that sit on opposite sides of the torso or
    skirt (hand at side → hand behind back, hand at side → chin). Add a via key out to the side.
  - *Candy-wrap wrists:* all the twist on one joint. Split twist across forearm and hand (we do
    50/50) and keep the total under about 90° from neutral; wrist flex under 60°, side bend under
    25° [RoT].
  - *Elbow and knee pops:* near full extension a two-bone chain is hypersensitive. With equal
    segments the bend is `2·acos(d / reach)`: shortening the reach by just 1% bends the joint 16°.
    Keep targets inside 95–97% of full reach and compress softly past that [RoT].
  - *Pole flips:* the elbow direction is undefined when it lines up with the hand direction;
    blending pole vectors through that line makes the elbow swing round. Normalise poles and keep
    them well off the shoulder-to-hand line at every key and every in-between.
  - *Hyper-extended fingers:* curls below 0 look broken past about −5°; check peace and point poses
    from the side.
  - *Floaty motion:* hang time longer than gravity allows, equal ease on both ends of a fall,
    landings with no knee bend, gestures that fade in by weight instead of moving.
  - *Robot loops:* constant-amplitude sines, both arms on the same phase, nods with equal cycles.

## 7. Applying it to our pose-keyframe system

| Rule | Mechanism |
|---|---|
| Slow in/out, settle, overshoot | Run the final pose through a per-channel spring (state `x, v` per key) instead of `smooth()` and exponential lerps. Give each channel group a frequency and damping from the table in section 3. Gesture keys become goals; the spring makes the motion. |
| Overlap, drag | Per-group delay on the gesture clock: evaluate torso keys at `t`, arm targets at `t − 0.03…0.06`, wrist at `t − 0.10`, fingers at `t − 0.14`. Or simply give outer groups lower spring frequencies. |
| Anticipation | An optional `antic` on a gesture: a key at 10–20% of the stroke's delta, opposite in sign, 0.1–0.25 s before the first key. Or `r < 0` on that channel's second-order filter. |
| Arcs | Interpolate hand targets in shoulder-centred spherical terms (direction slerp + length lerp), or add a via point pushed outward by 10–20% of the travel. Reject paths whose in-betweens come within a torso radius of the body axis. |
| Snap and hold | Replace the single `attack/release` weight fade with timed phases per gesture: prep, stroke, hold, retract, each with its own duration in seconds (not a fraction of the total). |
| No twinning | Build stances from two different arm poses; delay one side's clock by 2–4 f; add a per-play random ±10% to amplitudes and ±15% to durations. |
| Weight | A weight-shift state machine (left / right, hold timers) feeding hips, spine and one bent knee. Soft-clamp IK reach. Ballistic root height for hops: `h(u) = 4·H·u·(1−u)` over `T = 2·√(2H/g)`, with crouch before and knee-bend after. |
| Eyes lead | One gaze controller: set the eye target at once, start head yaw 1–3 f later through a spring, chest later still; fire a blink when the shift exceeds 15–20°. |
| Gesture on stress | Split talking gestures into prep (on cue) and stroke (released on the next audio accent, with a timeout). Beats driven by the accent signal only. |
| No sine loops | Decaying cycles for nod, shake and wave; noise for drift; events for weight shifts. |
| Cuts | Inertialize: keep a per-channel offset with velocity at the cut and decay it with a spring. |
| Secondary action yields | Scale idle and talk layers down to 30–50% while a requested gesture's stroke and hold play. |

## 8. QA rubric

Render a filmstrip of the gesture at 30 fps (every frame for the first and last 0.5 s, every third
frame between), front view plus a three-quarter view. Score each item pass or fail.

| # | Check | A failure looks like |
|---|---|---|
| 1 | Is there anticipation before the main move? | The hand, hips or head leave straight toward the goal on frame 1. |
| 2 | Does every part ease out of rest and into the pose? | Frame-to-frame spacing is even, or largest on the first frame. |
| 3 | Does she settle, or just stop? | Last moving frame equals the hold exactly; no overshoot, hair is the only thing still moving. |
| 4 | Do the hands travel on arcs? | Plotted wrist positions form a straight line, or the hand cuts through chest, hip or skirt. |
| 5 | Do parts arrive in order? | Chest, arm, wrist and fingers all reach their pose on the same frame. |
| 6 | Does anything pop between two frames? | An elbow, knee, wrist or finger jumps more than about 15° in one frame while its neighbours barely move; an elbow swings round. |
| 7 | Is the held pose asymmetric? | Left and right arms mirror each other; hips centred; head upright. |
| 8 | Does the silhouette read? | Filled black, the gesture cannot be named; hands merge with the torso or cover the face. |
| 9 | Is there a clear line of action and weight on a leg? | Spine vertical and straight in a "lively" pose; both knees locked; bend happens at one joint. |
| 10 | Do the feet stay put? | Feet drift or rotate on the floor while planted; she turns like a turntable. |
| 11 | Is the timing snappy with real holds? | The move takes more than about 12 f to arrive, or the hold is under 8 f; the whole thing drifts. |
| 12 | Does a jump or hop obey gravity? | She hangs at the top, leaves or lands at zero speed, lands without bending the knees. |
| 13 | Are repeated cycles varied and decaying? | Wave, nod or shake cycles are identical in size and period; it starts and ends mid-cycle. |
| 14 | Is the hold alive? | Any 10 consecutive hold frames are pixel-identical apart from hair. |
| 15 | Do the eyes lead and is there a blink on the turn? | Head and eyes move together, or the head arrives first; no blink on a turn over 20°; eyes ease slowly. |
| 16 | Does the face lead the body and leave after it? | Expression pops on after the pose lands, or vanishes while the pose is still held. |
| 17 | Do hair, skirt and tie follow through and then rest? | They stay rigid, swing for more than 1.5 s, or pass through the body or arms. |
| 18 | Are wrists and fingers clean? | Wrist bent past about 60° or twisted like a wrapper; fingers bent backward; peace V lopsided. |
| 19 | Does it start from, and return to, whatever she was doing? | A visible jump or brake at the cut in or out; she visits the rest pose between two gestures. |
| 20 | With speech: does the stroke land on a stressed word? | The gesture peaks in a pause or after the word; hands bob at a fixed rhythm unrelated to the voice. |

A gesture ships when items 2, 3, 4, 6, 7, 10 and 19 all pass and no more than two others fail.

## Sources

- 12 principles (Thomas & Johnston, *The Illusion of Life*, 1981), summary: https://en.wikipedia.org/wiki/Twelve_basic_principles_of_animation
- Follow through and overlapping action: https://en.wikipedia.org/wiki/Follow_through_and_overlapping_action
- Animation Mentor, overlap offsets per joint: https://www.animationmentor.com/?p=96605
- Daniel Holden, "Spring-It-On: The Game Developer's Spring-Roll-Call": https://theorangeduck.com/page/spring-roll-call
- t3ssel8r, "Giving Personality to Procedural Animations using Math", as reported by Hackaday: https://hackaday.com/2022/06/30/a-math-based-personality-for-games
- David Bollo, "High Performance Animation in Gears of War 4" (SIGGRAPH 2017 talk): https://history.siggraph.org/wp-content/uploads/2022/09/2017-Talks-Bollo_High-Performance-Animation-in-Gears-of-War-4.pdf and the GDC 2018 inertialization talk: https://gdcvault.com/play/1025165/Inertialization-High-Performance-Animation-Transitions
- Madeo, Peres & Lima, review of gesture phases (Kendon, McNeill): https://arxiv.org/pdf/1312.4640
- Shattuck-Hufnagel & Ren, gesture strokes and pitch accents: https://pmc.ncbi.nlm.nih.gov/articles/PMC6137092
- Chu & Hagoort, synchronisation of speech and gesture: https://pure.mpg.de/pubman/item/item_1952083_7/component/file_2056416/Chu_hagoort_JEP_2014.pdf
- Włodarczak et al., listener head gestures and feedback: https://www.cs.utep.edu/nigel/feedback/pdf/P25wlodarczak.pdf
- Blomsma et al., "Backchannel behavior is idiosyncratic": https://www.cambridge.org/core/journals/language-and-cognition/article/backchannel-behavior-is-idiosyncratic/F75D0AEEAF258399166A58E3DDCC7D7E
- Lee, Badler & Badler, "Eyes Alive" (SIGGRAPH 2002): https://www.cis.upenn.edu/~badler/papers/EyesAlive.pdf
- Eye-head gaze shift review: https://pmc.ncbi.nlm.nih.gov/articles/PMC2605952
- Brych et al., blink rate and speaking (cites Bentivoglio et al. 1997): https://pmc.ncbi.nlm.nih.gov/articles/PMC8500445
- Sforza et al., eyelid motion in spontaneous blinking: https://pubmed.ncbi.nlm.nih.gov/18565090/
- Blink durations: https://en.wikipedia.org/wiki/Blink
- Respiratory rate: https://en.wikipedia.org/wiki/Respiratory_rate
- VRM spring bone implementation notes: https://vrm.dev/en/api/spring/spring_and_scaling

Not verified from a source, and marked [RoT] above: all anticipation, overshoot, hold and
expression timings; per-joint delays beyond "1–2 frames"; idle fidget intervals; spring-bone value
ranges; blink placement rules; lip-sync tips; gesture phase durations other than the three sourced
rows in section 4.

## The camera

The camera supports a gesture; it never performs one. A gesture may name a shot
(`camera: during({ push: 0.1, y: 0.04, roll: 0.035 })`) and the avatar eases to it
on a critically damped spring, then home when the gesture retracts.

- Push in for something small and close (a wink, a thought); pull back for
  something big (a jump, a stretch) so nothing leaves the frame.
- Keep it small: a tenth of the distance, a few hundredths of a frame, under
  0.1 rad of orbit, under 0.04 rad of roll. Roll is for a pose, never for talk.
- One move per gesture, started with the gesture and finished before its
  stroke lands. No move during ordinary talking gestures.
- Film it with `--views cam`, which is the only view that shows the move.

## The light profile (a slow GPU)

The kiosk's Raspberry Pi renders the same model as a desktop and was the only
screen that struggled. `quality="light"` on `Avatar` (see
`client/src/components/Avatar/lightweight.ts`) spares it: no outline pass,
textures at 1024, per part only the face shapes that move it, no MSAA, 30
frames a second. Every other screen keeps full quality; the choice is per
device (Settings, Auto by default). Nothing in a gesture needs to know: write
gestures as before, and film one in the light profile with `--quality light`
when a face or a prop matters to it.


Still under 27 fps in light, the drawing buffer shrinks a step at a time (100, 85, 70, 60 %) while the canvas keeps its size on screen. A step that buys under 2 fps is taken back and the search stops, since the GPU was then not short of pixels. The result is kept per device (`ts_avatar_light_scale`; delete it to search again) and every step is a `[client:kiosk] avatar: drawing at …` line in the server log.

## Acts (longer routines)

`motions/acts.ts` holds the routines that run 9 to 13 seconds: `phone`, `game`, `dance`, `camera`.
They are ordinary gestures, with two extra hooks:

- `prop: { name: 'phone' | 'console', hand?, show: (c) => 0..1 }` puts something in her hand. Raise `show`
  only once the hand is out of sight (behind the hip), so the prop is "pulled out" and never pops in.
- `lights: (c) => 0..1` turns the room down and the party lights on (`stage.ts`).

Rules that came out of filming them: keep a held prop below the chin or beside the head, never across the
eyes; a spin needs about 1.8 s to stay under the 6 cm elbow and knee limit; one act per reply at most; an
act she started herself must give way the moment she is spoken to (`ACT_SETTLE`).
