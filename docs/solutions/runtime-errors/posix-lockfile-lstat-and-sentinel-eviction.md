---
schema: odin-learning/v1
record_kind: solution
date: 2026-12-17
title: Guard POSIX lockfile eviction with lstat, monotonic deadlines, and owner tokens
category: runtime-errors
module: storage-locking
problem_type: runtime_error
component: file-lock
severity: high
symptoms:
  - Lock acquisition spins at 100% CPU past its configured timeout on a dangling symlink
  - Concurrent stale-lock eviction deletes a newly acquired live lock and breaks mutual exclusion
root_cause: async_timing
resolution_type: code_fix
applies_when:
  - Coordinating writers on a POSIX filesystem with O_CREAT and O_EXCL lockfiles
  - Evicting stale lockfiles after a crash timeout
tags:
  - posix
  - file-lock
  - toctou
  - symlink
  - concurrency
evidence: observed
---

# Guard POSIX lockfile eviction with lstat, monotonic deadlines, and owner tokens

## Invariant

A POSIX lockfile protocol that acquires locks with exclusive creation and evicts stale locks must obey four rules.
First, inspect existing lock entries with `lstat`, never `stat`.
Second, bound wait loops with a monotonic clock checked before every retry iteration.
Third, serialize stale or non-regular lock eviction behind a short-lived exclusive sentinel lock that re-verifies unchanged inode and modification time (or non-regular file type) before unlinking.
Fourth, store a unique per-acquisition owner token in the lockfile and verify that token before unlinking on release.

## Scope

This invariant holds on POSIX filesystems where multiple processes or tasks coordinate through lockfiles created with `O_CREAT | O_EXCL`.
It does not apply to kernel-managed advisory locks (`flock` or `fcntl` byte-range locks), where the kernel releases locks automatically when a file descriptor closes.
Wall-clock time still compares against filesystem `mtimeMs` for staleness age, while retry deadlines use a monotonic clock.

## Material Consequence

Calling `stat` on a dangling symlink at the lock path returns `ENOENT` while exclusive `open` returns `EEXIST`.
If the wait loop retries immediately on `ENOENT` without checking a deadline, every caller hangs at 100% CPU forever.
Without serialized eviction and owner-token checks, two contenders that observe the same stale lock can unlink a third worker's fresh live lock (or a slow holder finishing after eviction can delete its successor's lock), breaking mutual exclusion and silently losing updates.

## Enforcement

Enforce this invariant directly in the shared lock primitive so callers cannot open or unlink lockfiles directly.
Back it with deterministic behavioral tests that prove:
- A dangling symlink at the lock path is evicted without spinning past the deadline.
- Two contenders racing to evict the same stale lock maintain a maximum concurrency of 1.
- A holder whose lock file was replaced by another owner does not unlink the replacement lock on exit.
- A held active lock fails deterministically when the monotonic wait deadline expires.

## Counterexample

If a crash kills a process while it holds the eviction sentinel lock itself, eviction stalls until the sentinel lock ages past its own stale threshold.
A short sentinel stale bound keeps recovery bounded while preventing simultaneous evictors from deleting a newly created primary lock.
Replacing `unlink` with `rename` on the primary lock path does not remove the dual-evictor race because POSIX `rename` resolves by path rather than inode and can rename away a fresh lock created between `lstat` and `rename`.
