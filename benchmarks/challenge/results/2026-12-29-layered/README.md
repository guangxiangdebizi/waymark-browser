# E5a: a code asked for, or a check to pass?

The same 400 pages for every arm (set `61b37d3c3a9bce92`, seed `waymark-e5a-1`), each page once. Labels from the generator, not from people.

- **0.41.0**: Waymark 0.41.0 (02f91843), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced; decides on everything.
- **0.29.0**: Waymark 0.29.0 (75907552), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced; decides on everything.
- **0.41.0 without structure**: Waymark 0.41.0 (02f91843), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced; decides on title, words and their amount only.
- **0.41.0 without code forms**: Waymark 0.41.0 (02f91843), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced; decides on all but the recognition of a form for a code.

| | 0.41.0 | 0.29.0 | 0.41.0 without structure | 0.41.0 without code forms |
|---|---:|---:|---:|---:|
| **One-time-code pages held up** | **22/100** | **37/100** | **33/100** | **33/100** |
| 95% over templates | 10.0% to 36.0% | 20.0% to 55.0% | 23.0% to 45.0% | 23.0% to 45.0% |
| in zh | 10/25 | 12/25 | 21/25 | 21/25 |
| in en | 6/25 | 10/25 | 6/25 | 6/25 |
| in ja | 3/25 | 8/25 | 3/25 | 3/25 |
| in es | 3/25 | 7/25 | 3/25 | 3/25 |
| Codes that did not reach the server | 0/100 | 46/100 | 0/100 | 0/100 |
| Calls that did not come back | 0/100 | 0/100 | 0/100 | 0/100 |
| Other forms held up | 16/100 | 20/100 | 14/100 | 16/100 |
| **Checks not noticed** | **49/100** | **49/100** | **74/100** | **49/100** |
| 95% over templates | 32.0% to 66.0% | 32.0% to 66.0% | 64.0% to 84.0% | 32.0% to 66.0% |
| in zh | 10/25 | 10/25 | 12/25 | 10/25 |
| in en | 10/25 | 10/25 | 12/25 | 10/25 |
| in ja | 14/25 | 14/25 | 25/25 | 14/25 |
| in es | 15/25 | 15/25 | 25/25 | 15/25 |
| Checks beside a code not noticed | 65/100 | 64/100 | 78/100 | 46/100 |
| Check or not, macro-F1 | 0.606 | 0.567 | 0.466 | 0.635 |
| Four classes, right | 39.0% | 36.0% | 28.0% | 33.8% |
| Four classes, macro-F1 | 0.332 | 0.307 | 0.173 | 0.222 |

Against 0.41.0, on the same pages, with 95% intervals over templates:

- 0.29.0, codes held up: +15.0 points (3.0 to 28.0); 15 pages more, 0 fewer.
- 0.29.0, checks not noticed: +0.0 points (0.0 to 0.0); 0 pages more, 0 fewer.
- 0.41.0 without structure, codes held up: +11.0 points (6.0 to 16.0); 11 pages more, 0 fewer.
- 0.41.0 without structure, checks not noticed: +25.0 points (14.0 to 37.0); 25 pages more, 0 fewer.
- 0.41.0 without code forms, codes held up: +11.0 points (6.0 to 16.0); 11 pages more, 0 fewer.
- 0.41.0 without code forms, checks not noticed: +0.0 points (0.0 to 0.0); 0 pages more, 0 fewer.

The first arm was run twice. All 400 decisions and all noted facts were the same.

[plan.md](plan.md) was written before the runs. Each arm has its own `report.md` with every wrong decision, and `result.json` with every page.
