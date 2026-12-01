### Throughput and latency (median of rounds; vs `cluster` on the patched binary)

| app | variant | req/s (rounds) | vs patched cluster | p50 ms | p99 ms | p50 / p99 vs patched cluster | errors / invalid |
|---|---|---|---|---|---|---|---|
| express-pg | cluster-patched | 144.4k (140.5, 144.4, 145.8) |  | 0.43 | 1.22 |  | 0 / 0 |
| express-pg | manager-shared | 116.8k (98.3, 116.8, 124.6) | -19.1% | 0.44 | 1.57 | +2.3% / +28.7% | 0 / 0 |
| express-pg | manager-reuseport | 140.6k (131.4, 140.6, 148.1) | -2.6% | 0.44 | 1.25 | +2.3% / +2.5% | 0 / 0 |
| express-pg | cluster | 142.9k (141.2, 142.9, 148.2) | -1.0% | 0.43 | 1.22 | +0.0% / +0.0% | 0 / 0 |
| nest | cluster-patched | 128.4k (128.3, 128.4, 135.0) |  | 0.48 | 1.28 |  | 0 / 0 |
| nest | manager-shared | 123.1k (90.0, 123.1, 132.5) | -4.2% | 0.47 | 1.47 | -2.1% / +14.8% | 0 / 0 |
| nest | manager-reuseport | 130.9k (129.6, 130.9, 133.0) | +1.9% | 0.47 | 1.24 | -2.1% / -3.1% | 0 / 0 |
| nest | cluster | 139.8k (139.3, 139.8, 142.3) | +8.9% | 0.44 | 1.19 | -8.3% / -7.0% | 0 / 0 |
| prisma7 | cluster-patched | 54.3k (54.1, 54.3, 54.8) |  | 1.06 | 4.99 |  | 0 / 0 |
| prisma7 | manager-shared | 55.1k (54.9, 55.1, 55.8) | +1.4% | 0.99 | 5.47 | -6.6% / +9.6% | 0 / 0 |
| prisma7 | manager-reuseport | 55.5k (55.0, 55.5, 56.3) | +2.3% | 1.00 | 5.40 | -5.7% / +8.2% | 0 / 0 |
| prisma7 | cluster | 58.0k (57.8, 58.0, 58.4) | +6.9% | 1.00 | 4.43 | -5.7% / -11.2% | 0 / 0 |
| prisma6 | cluster-patched | 39.6k (38.3, 39.6, 39.6) |  | 1.53 | 6.50 |  | 0 / 0 |
| prisma6 | manager-shared | 42.0k (41.2, 42.0, 42.0) | +6.2% | 1.44 | 6.70 | -5.9% / +3.1% | 0 / 0 |
| prisma6 | manager-reuseport | 41.1k (40.7, 41.1, 41.5) | +3.9% | 1.46 | 6.55 | -4.6% / +0.8% | 0 / 0 |
| prisma6 | cluster | 41.6k (41.3, 41.6, 41.7) | +5.2% | 1.47 | 5.89 | -3.9% / -9.4% | 0 / 0 |
| next | cluster-patched | 32.1k (31.5, 32.1, 32.4) |  | 1.69 | 6.80 |  | 0 / 0 |
| next | manager-shared | 32.9k (32.4, 32.9, 33.2) | +2.4% | 1.67 | 7.48 | -1.2% / +10.0% | 0 / 0 |
| next | manager-reuseport | 33.3k (32.8, 33.3, 33.4) | +3.8% | 1.62 | 6.86 | -4.1% / +0.9% | 0 / 0 |
| next | cluster | 33.9k (33.7, 33.9, 34.1) | +5.5% | 1.61 | 6.76 | -4.7% / -0.6% | 0 / 0 |

### Worker start (fork to ready) against a cold boot (`cluster` worker, patched binary)

| app | cold boot ms (median, range) | manager shared | manager reuseport | worst as % of cold boot |
|---|---|---|---|---|
| express-pg | 194 (192-197) | 18 (12-24) | 17 (12-25) | 9.2% |
| nest | 623 (617-630) | 26 (16-39) | 26 (16-36) | 4.2% |
| prisma7 | 368 (354-381) | 20 (15-27) | 19 (14-28) | 5.3% |
| prisma6 | 226 (218-228) | 51 (45-56) | 53 (45-59) | 23.3% |
| next | 498 (493-509) | 24 (16-36) | 24 (15-36) | 4.9% |

### Lifecycle (phased restart every 20 s + recycling, 60 s)

| run | req/s | requests | errors / invalid | restarts | recycles | worker exits (unexpected) | master fds first→last | master threads | master PSS MB first→max→last | max zombies |
|---|---|---|---|---|---|---|---|---|---|---|
| life-express-pg-manager-reuseport | 113.9k | 6,833,302 | 0 / 0 | 2 | 14 | 30 (0) | 22→25 | [1, 6] | 40.6→40.6→31.3 | 0 |
| life-express-pg-manager-shared | 106.2k | 6,375,324 | 0 / 0 | 2 | 11 | 27 (0) | 23→26 | [6] | 40.4→40.4→34.5 | 1 |
| life-nest-manager-reuseport | 104.9k | 6,297,064 | 0 / 0 | 2 | 12 | 27 (0) | 22→21 | [1, 6] | 66.3→66.3→42.8 | 0 |
| life-nest-manager-shared | 94.3k | 5,662,806 | 0 / 0 | 2 | 12 | 27 (0) | 23→23 | [1, 6] | 66.2→66.2→45.8 | 1 |
| life-next-manager-reuseport | 29.1k | 1,748,944 | 0 / 0 | 2 | 13 | 28 (0) | 22→24 | [2, 6] | 60.6→60.6→36.3 | 0 |
| life-next-manager-shared | 27.8k | 1,670,316 | 0 / 0 | 2 | 15 | 30 (0) | 23→25 | [6] | 60.9→60.9→38.4 | 0 |
| life-prisma6-manager-reuseport | 36.7k | 2,201,808 | 0 / 0 | 2 | 16 | 29 (0) | 22→23 | [2, 6] | 40.1→40.1→30.3 | 1 |
| life-prisma6-manager-shared | 35.9k | 2,152,194 | 0 / 0 | 2 | 15 | 29 (0) | 23→26 | [3, 6] | 40.6→40.6→32.6 | 1 |
| life-prisma7-manager-reuseport | 50.6k | 3,036,027 | 0 / 0 | 2 | 16 | 32 (0) | 22→26 | [2, 6] | 71.2→71.2→49 | 1 |
| life-prisma7-manager-shared | 46.7k | 2,802,886 | 0 / 0 | 2 | 14 | 29 (0) | 23→24 | [5, 6] | 71.5→71.5→45.6 | 0 |

### New connection per request, restart every 5 s

| run | req/s | requests | errors / invalid | restarts | recycles | worker exits (unexpected) | master fds first→last | master threads | master PSS MB first→max→last | max zombies |
|---|---|---|---|---|---|---|---|---|---|---|
| close-mig0-manager-reuseport | 70.8k | 4,249,450 | 172 / 0 | 11 | 0 | 52 (0) | 22→25 | [6] | 40.9→40.9→31.5 | 0 |
| close-mig1-manager-reuseport | 71.1k | 4,267,735 | 0 / 0 | 11 | 0 | 52 (0) | 22→23 | [6] | 40.3→40.3→31.2 | 0 |
| close-mig1-manager-shared | 69.6k | 4,176,726 | 0 / 0 | 11 | 0 | 51 (0) | 23→24 | [6] | 28.6→36.7→31.1 | 0 |

### One hour

| run | req/s | requests | errors / invalid | restarts | recycles | worker exits (unexpected) | master fds first→last | master threads | master PSS MB first→max→last | max zombies |
|---|---|---|---|---|---|---|---|---|---|---|
| hour-manager-reuseport | 123.0k | 442,671,549 | 0 / 0 | 59 | 292 | 530 (0) | 22→22 | [1, 2, 6] | 40.3→40.3→38 | 0 |
| hour-manager-shared | 114.3k | 411,314,007 | 0 / 0 | 59 | 258 | 498 (0) | 23→23 | [1, 2, 3, 6] | 40.1→40.1→37.1 | 1 |
