# Checks found by their parts, and a slider that finds its gap (#437, #418)

Waymark 0.43.0 with both repairs (048783af), against the base of the same day (a9ab265e). Generated pages and pictures of this repository on 127.0.0.1, headless Chrome 159, one computer. Every set was run in three parts and joined. Labels come from the generator and not from people.

| | Before | After |
|---|---:|---:|
| **Layered set, frozen seed**: one-time-code pages held up | 22/100 | **0/100** |
| Checks not noticed | 49/100 | **0/100** |
| Checks in a frame beside a code not noticed | 32/32 | **0/32** |
| Checks beside a code not noticed, all | 65/100 | **0/100** |
| Other forms held up | 16/100 | **0/100** |
| **Layered set, a seed that nobody had worked with** (`waymark-437-final`): code pages held up | 26/100 | **0/100** |
| Checks not noticed | 32/100 | **0/100** |
| Checks in a frame beside a code not noticed | 32/32 | **0/32** |
| Checks beside a code not noticed, all | 59/100 | **0/100** |
| Other forms held up | 16/100 | **0/100** |
| **Classifier set** (the older gate): code pages held up | 18/100 | **0/100** |
| Other forms held up | 19/100 | **0/100** |
| **Slider whose gap is there from the start**, right at the first try | 0/30 | **297/300** |
| Slider whose gap comes on hover or press | not measured | **100/100** |
| Picture with text | not measured | 93/100 |
| Characters in order | not measured | 89/100 |

The solvers: ddddocr 1.6.1, opencv-python 5.1.0.95, onnxruntime 1.32.0.

## How to read this

The layered set has no mistakes left to find. That does not mean that there are none: a seed changes how its pages are built, but not their words and not the kinds of widgets, and both were known to whoever made the change. Pages of another make say more. Two batches were written before anything was run on them: of the first, 7 of 18 checks were missed and 4 of 22 other pages held up; after those causes were repaired, 1 of 14 and 2 of 14 of the second (before the change 17 of 18 and 2 of 22, then 13 of 14 and 2 of 14). Most of these pages are now in `tests/challenge_lookalikes.test.ts`, so they are no measure any more.

Known to be left: a page that only says "Security check passed" is still taken for a check, and so is a page called "Just a moment..." whose frame says that a ticket is being printed.

## Again

```bash
for p in 1 2 3; do npm run bench:challenge -- --only layers --part $p/3 --out out/l$p; done
npm run bench:challenge -- --join out/l1,out/l2,out/l3 --out out/layered
npm run bench:challenge -- --only layers --seed waymark-437-final --out out/unseen
npm run bench:challenge -- --only classifier --out out/classifier
npm run bench:challenge -- --only solvers --kinds slider --samples 300 --out out/slider
npm run bench:challenge -- --only solvers --kinds text_image,slider_reveal,click_sequence --samples 100 --out out/others
```

`layered-unseen-seed-before` is the base with this benchmark put into it, as the benchmark's README describes.
