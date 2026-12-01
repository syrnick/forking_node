### Workers crashing at a constant rate (median of rounds)

Load window: 120 s from the moment every worker listens; 48 keep-alive connections; each server closes a connection after 200 requests.

| variant | crash 1 in N requests | rounds | crashes (or taints) per run | served req/s | vs no crashes | p50 / p99 ms | failed requests | replacement listening after (p50) | worker availability | seconds under 50% of no-crash req/s |
|---|---|---|---|---|---|---|---|---|---|---|
| parallel | never | 3 | 0 (0, 0, 0) | 2,880 | +0% | 13.8 / 77 | 0 | - | 100.0% | 0 |
| parallel | 50,000 | 3 | 8 (8, 6, 8) | 2,752 | -4% | 14.6 / 72 | 111 | 0.08 s | 99.9% | 0 |
| parallel | 10,000 | 3 | 26 (26, 25, 34) | 2,522 | -12% | 16.6 / 73 | 350 | 0.07 s | 99.0% | 0 |
| parallel_throw | 50,000 | 3 | 6 (6, 2, 7) | 2,766 | -4% | 14.4 / 78 | 0 | 0.10 s | 100.0% | 0 |
| parallel_throw | 10,000 | 3 | 39 (39, 41, 36) | 2,524 | -12% | 15.1 / 77 | 0 | 0.09 s | 100.0% | 0 |
| cluster | never | 3 | 0 (0, 0, 0) | 3,248 | +0% | 12.8 / 45 | 0 | - | 100.0% | 0 |
| cluster | 50,000 | 3 | 5 (2, 5, 7) | 2,069 | -36% | 20.3 / 62 | 79 | 37.52 s | 62.1% | 28 |
| cluster | 10,000 | 3 | 11 (11, 11, 11) | 914 | -72% | 25.1 / 82 | 44,546 | 38.83 s | 28.5% | 94 |
| cluster_throw | 10,000 | 3 | 0 (0, 0, 0) | 3,109 | -4% | 13.6 / 48 | 0 | - | 100.0% | 0 |

### req/s per 5 s, first round, crash 1 in 10,000

- parallel: 2,526 2,629 2,414 2,428 2,417 2,634 2,807 2,658 2,364 2,412 2,551 2,398 2,217 2,706 2,720 2,289 2,445 2,395 2,785 2,667 2,492 2,567 2,583 2,540
- parallel_throw: 2,178 2,340 2,530 2,558 2,583 2,547 2,357 2,341 2,615 2,690 2,737 2,634 2,595 2,788 2,810 2,628 2,801 2,726 2,496 2,358 2,273 2,539 2,865 2,679
- cluster: 2,145 1,990 1,613 1,173 1,126 820 772 914 1,459 210 666 0 0 0 0 68 753 1,162 2,471 2,143 1,966 477 0 0
