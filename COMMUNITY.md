# Forking Node.js: what the community has said

Dec 5, 2026 · research from public GitHub issues and pull requests, mailing lists and related projects; every quote links to its source.

This page collects what Node.js maintainers have said about a real `fork()`: one that copies a running process instead of starting a new one. It is background for proposing `node:fork` upstream: which objections we have to answer, who has been open to the idea, and what the project built instead.

## Summary

- **There is no formal project position.** The Technical Steering Committee (TSC) has never discussed it: nothing in [nodejs/TSC](https://github.com/nodejs/TSC) or in Node's issue tracker went to a TSC agenda. All we have are comments in a handful of issue and PR threads, from 2011 to 2023.
- **The maintainer view is consistent: no.** Ben Noordhuis, a longtime core and libuv maintainer, wrote almost every response, and his answer has been the same for twelve years: Node.js is not fork-safe, and making it fork-safe costs more than it gives.
- **One TSC member was open to it, under conditions.** Joyee Cheung (who leads the startup snapshot work) called a flag-gated fork "very interesting", provided it refuses to fork once threads exist. That is the shape of our `--experimental-fork`.
- **Two attempts died without a decision.** A 2019 PR that added fork support to Node's embedder API was rejected in review and closed for inactivity. A 2020 feature request was closed by the stale bot. Nobody has brought numbers: both threads argued about feasibility, never about benefit.
- **The project invested in startup snapshots instead.** They are portable and safe, but they can't capture a running process: open handles, in-flight async work, warmed JIT code.

## Timeline

| when | where | what happened |
|---|---|---|
| 2011 | [nodejs mailing list](https://groups.google.com/g/nodejs/c/Q0fE5ul68F0) | Someone forked Node.js through an addon and it seemed to work. Noordhuis: "That it works is purely accidental - Node is not fork safe." `fork()` copies only the calling thread, and Node does file I/O in other threads, so a lock held by one of them stays held forever in the child. |
| 2014-2015 | [#224](https://github.com/nodejs/node/issues/224), [PR #1718](https://github.com/nodejs/node/pull/1718) | `child_process.fork()` starts a new Node.js, it doesn't copy this one. Renaming it was proposed; instead the docs now say it's unrelated to the system call. Renaming was ruled out again in 2022 ([#42418](https://github.com/nodejs/node/issues/42418)). |
| 2016 | [V8 CL 2420063002](https://codereview.chromium.org/2420063002) | V8 adds `--single-threaded`: no background compiler or GC threads. Embedders that fork, such as Ruby's [mini_racer](https://github.com/rubyjs/mini_racer), later rely on it. |
| 2016 | [#5798](https://github.com/nodejs/node/issues/5798) | In a debate about OpenSSL's random number generator, Noordhuis argued that forking "is not an issue for node.js": Node doesn't fork, so random state copied into a child isn't a concern. |
| 2018 | [#24539](https://github.com/nodejs/node/issues/24539) | `process.pid` is wrong after `daemon()` (which forks). Declined: "Node.js is not the least bit fork-safe so I don't think it makes much sense to try and fix this. It would give the false impression that we support forking when the reality is that we don't and won't." |
| Aug 2019 - Jan 2020 | [PR #28920](https://github.com/nodejs/node/pull/28920) "src: add fork(2) support" | legendecas adds `node::Fork(Environment*)` and `node::ForkPlatform()` for embedders to call after `fork(2)`. Rejected in review (below), closed for inactivity. |
| Nov 2020 - Jul 2023 | [#36107](https://github.com/nodejs/node/issues/36107) "POSIX fork and node" | Sam Saffron (mini_racer) proposes a fork behind an experimental flag, using V8's single-threaded platform. Joyee Cheung is open to it; Noordhuis isn't. The stale bot closed it in 2022; the 2023 comments came after that. |
| 2022-2023 | [fastest-jest-runner](https://github.com/goloveychuk/fastest-jest-runner) | A Jest runner forks a process that already has the test's dependencies loaded, once per test file, through an addon. It needs `--v8-pool-size=0`; its tracker has fork crashes from Node's platform threads ([#5](https://github.com/goloveychuk/fastest-jest-runner/issues/5), [#9](https://github.com/goloveychuk/fastest-jest-runner/issues/9)). |

## The arguments, in their words

### Against: Ben Noordhuis

From [PR #28920](https://github.com/nodejs/node/pull/28920) (2019):

> Calling fork() at an inopportune time leaves the program in an inconsistent state (example: mutex held by another thread stays locked forever) so I don't see how this could ever be made to work reliably. As such, I'm not really inclined to accept this PR.

> A solution that results in random hangs and crashes is not something I call an improvement.

> Libuv is self-contained enough that it can reinitialize after a fork (e.g. it recreates the mutexes it uses) and even then it comes with a big fat "use at your own risk" warning.
>
> Node.js isn't self-contained. All the code in deps/ would have to be fork-proof too in order for Node.js to be fork-proof.

On forking early, before the dependencies start their threads:

> That would need to happen so early (before V8/openssl/etc. are initialized) that there's no point to fork(). Just spawn a new process.

On listing what is safe today:

> That would just be a snapshot, a summary of the current state of affairs. The code base evolves and so do our dependencies. What works now may not work in the future.

From [#36107](https://github.com/nodejs/node/issues/36107) (2023):

> I don't think the cost/benefit ratio is there. There's an almost infinitely long tail of things that can break when node is forked.

> Don't take this the wrong way but if you think V8's thread pool is the only obstacle, then you haven't thought it through. Just off the top of my head:
>
> - libuv has its own thread pool
> - node has the worker_threads module
> - node and its dependencies have _tons_ of mutexes, condition variables, etc. that go boom after a fork()
> - things like file descriptors may or may not exist in two processes simultaneously now
> - add-ons (native modules) are like all of the above except worse
>
> I can go on and on. That "almost infinitely long tail" quip wasn't hyperbole.

### Open to it: Joyee Cheung

From [#36107](https://github.com/nodejs/node/issues/36107) (2020):

> Sounds very interesting. I imagine though that we need to somehow enforce a constraint so that users won't fork after the libuv thread pool or any worker thread is created, or if this is behind a flag we should just disable features that would lead to any of these.

### For: the people who asked

- **legendecas**, the author of PR #28920, proposed a narrower promise: an experimental fork API guaranteed only for a subset of built-in modules (fs, buffer, …), since "most of node modules are not been used by the incubator process". Everything else could keep changing without fork in mind.
- **Sam Saffron** needs it for mini_racer, which runs V8 inside forking Ruby servers. After Noordhuis's list he replied "I hear you, makes sense".
- **goloveychuk** asked in 2023 whether a proof-of-concept PR "has any chance to be merged", given that Windows can't be supported. The answer was the cost/benefit comment above.

## What the project built instead

- **Startup snapshots** ([talk by Joyee Cheung](https://gitnation.com/contents/nodejs-startup-snapshots)). Node.js starts from a V8 snapshot of its own bootstrap, and since v18.8 `--build-snapshot` lets an app snapshot its own startup.
  - **Advantages:** portable, deterministic, no live parent process needed.
  - **Limits:** all async work must have finished before the snapshot, so it can't hold open handles, connections or a listening socket. Compiled hot code isn't kept either: every process warms up its JIT again. Memory isn't shared between the processes started from it.
- **Elsewhere:**
  - Electron starts every Node-hosting process, including `child_process.fork()` children, from the snapshot and code cache ([electron#53134](https://github.com/electron/electron/pull/53134)).
  - Cloudflare's workerd uses a "zygote" Worker to produce a snapshot that new Workers start from, rather than forking ([workerd#8405](https://github.com/cloudflare/workerd/pull/8405)).
- **Checkpoint/restore** has the same problems as fork, and the same answers. AWS Lambda SnapStart supports Java, Python and .NET but [not Node.js](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html). Its [uniqueness guide](https://docs.aws.amazon.com/lambda/latest/dg/snapstart-uniqueness.html) asks apps to regenerate random seeds and IDs after a restore, as our `afterFork` hooks do.
- **Outside Node.js:**
  - Ruby forking servers run V8 through mini_racer's single-threaded mode, provided V8 is idle at the fork.
  - Python's multiprocessing, Ruby's Unicorn and Puma, and Android's zygote all fork after loading code, and all run into the same thread and descriptor problems.
  - "[A fork() in the road](https://www.microsoft.com/en-us/research/wp-content/uploads/2019/04/fork-hotos19.pdf)" (HotOS 2019) is the standard case against `fork()` in general.

## Each objection, and where this project stands

The objection list is a good checklist. The patch answers the mechanical items. The two maintenance arguments stay open and need a plan rather than code.

| objection | what the patched runtime does | still open |
|---|---|---|
| a lock held by another thread stays locked in the child | the fork happens with exactly one thread alive: it is refused (`EAGAIN`) while any other thread exists, so no other thread can hold a lock | addon state that isn't a thread (a lock held by the main thread itself, cached pids) isn't detected |
| V8's background threads | the Node platform stops its worker threads and the delayed-task scheduler before the fork and restarts them in both processes (`0003`, `0005`); V8 gets `Isolate::PrepareForFork()` and reseeds its random numbers (`0007`) | the V8 change is a new public API that needs the V8 team; heap pages lose `MADV_DONTFORK`, which slows `child_process.spawn` |
| libuv's thread pool | `uv_threadpool_stop()` / `uv_threadpool_start()`, with `EBUSY` while work is queued or running; `uv_loop_fork()` fixed for calls inside an I/O callback | upstream review in libuv |
| `worker_threads` | the fork is refused while any worker is alive | none: workers have to be started after the fork |
| mutexes and threads in `deps/` | OpenSSL's CA loader threads are joined before the fork (`0012`), the inspector's signal thread is handled, random-byte caches are dropped in the child (`0008`) | each dependency has to stay this way as it evolves (see below) |
| file descriptors in two processes | the app decides: `beforeFork`/`afterFork` hooks, `listen()` and handle passing over the IPC channel; `doc/fork-safety.md` lists the rules | `fork({ keepFds })`, which closes every other inherited socket in the child, is only a proposal (A4 item 4.5) |
| native addons | an addon with threads blocks the fork (`EAGAIN`), so it fails loudly | addons with sockets or caches but no threads fail silently; `doc/dependency-changes.md` proposes `fork.register()` for them |
| "what works now may not work in the future" | nothing yet | fork tests in Node's CI, so that a change in V8, libuv or OpenSSL that breaks forking fails a test instead of production; and an owner for the subsystem |
| cost against benefit | measured: startup, memory shared between processes, restart cost after a crash (`A4_REPORT.md`, `SPIKE_RESULTS.md`, the module-load traces in `build/results-modtrace/`) | the numbers have never been put to the project |

## How to approach the project

1. **Lead with how breakage is caught.** Noordhuis's objection is about the long tail, not about the first fork working. A proposal should show that unsafe states are refused with a clear error (`EAGAIN`, `EBUSY`, `ETIMEDOUT`) rather than producing a child that hangs, and say which tests run in CI.
2. **Bring the numbers.** Neither earlier thread had them. Ours cover startup, memory, throughput against `cluster`, and restart cost.
3. **Start where people were open.** Joyee Cheung's 2020 conditions (flag-gated, refuse once threads exist, disable the conflicting features) describe `--experimental-fork` almost exactly. The snapshot work is also the closest neighbour: a fork keeps what a snapshot can't.
4. **Split the work into upstream pieces that stand alone.** The `uv_loop_fork()` fix and the thread pool stop/start are libuv changes with their own tests and their own value. The platform thread stop/start is internal to Node. `node:fork` itself is the only part that needs a TSC decision, and it should come last.
5. **Expect Windows to come up.** There's no `fork()` on Windows. The API has to be clearly POSIX-only, as `process.getuid()` is.

## Gaps in this research

- No discussion from 2024 to 2026 turned up, in Node.js or in Deno and Bun.
- Noordhuis's current role in the project wasn't checked.
- The V8 change that #36107 cites (`chromium-review` 2416501) wasn't read; Saffron's description of it ("Single threading is now a platform option in v8 making it optionally fork safe") is unverified.
- Searches covered GitHub issues and PRs, the old mailing list and the web. Collaborator summits, TSC meeting notes and the OpenJS Slack weren't searched.

## Sources

- [nodejs/node PR #28920: src: add fork(2) support](https://github.com/nodejs/node/pull/28920)
- [nodejs/node #36107: POSIX fork and node](https://github.com/nodejs/node/issues/36107)
- [nodejs/node #24539: process.pid not updated after becoming daemon](https://github.com/nodejs/node/issues/24539)
- [nodejs/node #5798: Use system random generator in crypto](https://github.com/nodejs/node/issues/5798)
- [nodejs/node #224](https://github.com/nodejs/node/issues/224), [PR #1718](https://github.com/nodejs/node/pull/1718), [#42418](https://github.com/nodejs/node/issues/42418): the name `child_process.fork()`
- [nodejs mailing list: Fork a child process and share parent's memory](https://groups.google.com/g/nodejs/c/Q0fE5ul68F0)
- [v8-users: Cleaning up after a Posix fork](https://groups.google.com/g/v8-users/c/sosbtZ49m3U/m/JsXqmJCYAwAJ)
- [V8 CL 2420063002: --single-threaded](https://codereview.chromium.org/2420063002)
- [rubyjs/mini_racer](https://github.com/rubyjs/mini_racer)
- [goloveychuk/fastest-jest-runner](https://github.com/goloveychuk/fastest-jest-runner)
- [Node.js startup snapshots (Joyee Cheung)](https://gitnation.com/contents/nodejs-startup-snapshots)
- [electron/electron PR #53134](https://github.com/electron/electron/pull/53134)
- [cloudflare/workerd PR #8405](https://github.com/cloudflare/workerd/pull/8405)
- [AWS Lambda SnapStart](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html) and [its uniqueness guide](https://docs.aws.amazon.com/lambda/latest/dg/snapstart-uniqueness.html)
- [A fork() in the road, HotOS 2019](https://www.microsoft.com/en-us/research/wp-content/uploads/2019/04/fork-hotos19.pdf)
