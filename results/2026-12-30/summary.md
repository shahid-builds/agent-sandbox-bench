# Results results/2026-12-30

Runs: local-myajewby from The Dalles, Oregon, US (Google LLC)

| Provider | SDK | Cold start median | p90 | ok / runs | Pause | Resume to first output | Memory kept | Task median | ok / runs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E2B | e2b 2.68.0 | 533 ms | 582 ms | 30/30 | 332 ms | 478 ms | 10/10 | 13.6 s | 5/5 |
| Freestyle | freestyle 0.2.29 | 536 ms | 663 ms | 30/30 | 309 ms | 321 ms | 10/10 | 21.0 s | 5/5 |
| MIOSA | @miosa/sdk 3.20.1 | 657 ms | 732 ms | 30/30 | 24.9 s | 555 ms | 10/10 | 13.0 s | 5/5 |
| LumiCage | e2b 2.68.0 | 1447 ms | 1513 ms | 30/30 | 277 ms | 1345 ms | 10/10 | 20.5 s | 5/5 |
| Fly.io Sprites | @fly/sprites 0.3.0 | 2006 ms | 2520 ms | 30/30 | 27.1 s | 1386 ms | 10/10 | 10.2 s | 5/5 |
| PC Place | e2b 2.68.0 | 4607 ms | 5246 ms | 30/30 | not tested | – | – | – | – |

- pc-place: stopped after 30 sandboxes: the free tier allows 30 new sandboxes a day
