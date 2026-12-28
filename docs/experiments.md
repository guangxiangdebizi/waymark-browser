# Experiments: one layer at a time

Waymark puts a dozen layers between a site and a plain browser: start options, a DevTools proxy, the parts of a Persona, focus
emulation, a pointer that moves like a hand. When a site treats Waymark otherwise than Chrome, comparing the two as a whole does
not tell which layer it was. `waymark experiment` switches the layers one at a time and counts.

```bash
waymark experiment factors                       # the layers, their values, and what cannot be switched yet
waymark experiment run --matrix subtract         # Waymark as it is; each layer is taken away by itself
waymark experiment run --matrix add              # a plain browser; each layer is added by itself
waymark experiment report data/experiments/FILE.jsonl
```

Start with `subtract`: which layer, once gone, makes the difference go away? Then confirm with `add`: does it bring the
difference about by itself?

## A run

The built-in loopback probe uses the `standard_web` input tier so it measures full input plans. This override applies only to the probe's origin, not to a target you specify.

Every run starts a Waymark of its own in a new data folder, opens the test site, types, ticks a box, sends, and is thrown
away. The test site runs on this computer. It reads the browser as a site can, watches the input, and has a detector with
[rules of its own](../src/app/experiment/detector.ts): one sign makes it ask for a check, two make it refuse.

**The detector is ours.** It shows which layers leave a trace that a site could use. Whether a real site uses it, and how it
weighs it, only that site can tell.

- Each round has every condition once, in shuffled order, so that what changes with time hits all alike. Use ten rounds or more.
- The runs of a round share a seed. With the same `--seed` the order, the Persona, the pointer's way and the keys are the same.
- No window is shown and the pointer rests between the steps (`fixed` in the matrix changes both). What a browser without a
  window gives away by itself is left out of the detector's count (`detector.ignore`).

## The results

One line per run in `data/experiments/*.jsonl`: every factor with its value, seed, release, engine version, exit, time, whether a
check was asked for, status codes, what refused requests said (from the [network record](network-record.md)), the signs seen, the
input, and all the page read. Beside it a table by factor: runs, checks, the odds that chance alone did it (Fisher's exact
test against the base), whether the input was the same, status codes, and what the page read differently from the base in the
same round, as each round has a device of its own. A run that fails is counted as failed, not left out. Read the last column
too: a difference that the detector has no rule for shows only there.

## A matrix of your own

```json
{
  "name": "webgl-and-screen",
  "base": "waymark",
  "fixed": { "window": "headless", "input.idle": "off", "engine": "edge" },
  "factors": ["persona.webgl", "persona.screen"],
  "combinations": [{ "persona.webgl": "on", "persona.screen": "off" }],
  "detector": { "challengeAt": 1, "refuseAt": 2, "ignore": ["headless"] }
}
```

- `releases`: `{"0.30": "C:/waymark-0.30"}` adds built folders of other releases as values of the factor `release`. Older ones do
  not know the switches; they are compared as a whole.
- `recordings`: a file from `waymark experiment record`, which keeps how you move the mouse, for `input.model=replay`.
- `target`: `{"url": "…", "allow": ["host"]}` opens another address instead and only looks at it: nothing is typed or clicked.
  A site other than this computer has to be named in `allow`, and gets 60 runs at most. An address of a sign-in or a payment is
  opened once at most. Repeating a sign-in teaches the site about the experiment, and the account pays for it. Find the factor
  here, then confirm it by hand.

## Safety

The switches come from the runner and work only in a data folder it made; Waymark refuses to start with them anywhere else. No
setting takes a layer away from a browser that someone uses.
