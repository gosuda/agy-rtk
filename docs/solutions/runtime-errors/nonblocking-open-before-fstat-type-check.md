---
schema: odin-learning/v1
record_kind: solution
date: 2026-12-17
title: Open untrusted POSIX file paths non-blockingly before fstat type checks
category: runtime-errors
module: file-ingestion
problem_type: runtime_error
component: file-reader
severity: high
symptoms:
  - Reading a caller-supplied path hangs indefinitely when given a writerless POSIX named pipe
  - Blocking open stalls processing of all subsequent files in a batch scan
root_cause: missing_validation
resolution_type: code_fix
applies_when:
  - Opening caller-supplied or workspace file paths before validating regular-file type with fstat
  - Scanning batches of untrusted files on POSIX systems
tags:
  - posix
  - fifo
  - toctou
  - nonblocking
  - file-io
evidence: observed
---

# Open untrusted POSIX file paths non-blockingly before fstat type checks

## Invariant

When code opens an untrusted or caller-supplied path and relies on `fstat` on the opened descriptor to reject non-regular files, it must open the descriptor with `O_RDONLY | O_NONBLOCK | O_NOCTTY` on POSIX platforms.
Never rely on a blocking read-only `open` followed by `handle.stat()`, and never rely on a pre-open `stat()` alone without re-validating the opened handle.

## Scope

This invariant applies to POSIX systems (Linux, macOS, BSD) where named pipes (FIFOs) and terminal device nodes can exist at arbitrary filesystem paths.
On Windows, `O_NONBLOCK` and `O_NOCTTY` are undefined and resolve to `0`, leaving standard read-only flags intact.
On POSIX regular files, `O_NONBLOCK` has no adverse effect on normal reads.

## Material Consequence

A blocking `open(path, 'r')` on a POSIX FIFO with no open writer blocks the thread or event-loop worker forever before `handle.stat()` can run.
Checking `stat(path)` before a blocking `open()` leaves a TOCTOU window where the path can be swapped to a FIFO between the two syscalls.
Opening with `O_RDONLY | O_NONBLOCK | O_NOCTTY` returns immediately on a writerless FIFO, avoids acquiring a controlling terminal on a TTY node, and lets `handle.stat()` reject any non-regular descriptor safely before reading bytes.

## Enforcement

Construct the open flags centrally in the file reader and verify `!info.isFile()` plus size bounds on the opened handle before allocating read buffers.
Back this with a POSIX regression test that creates a real named pipe with `mkfifo` (with no writer), passes it ahead of a valid regular file in both library and CLI entrypoints, and asserts under a tight timeout that the FIFO is skipped and the following regular file is processed.

## Counterexample

If a regular file resides on a hard-hung network filesystem (such as an unreachable NFS mount), `O_NONBLOCK` does not prevent kernel I/O stalls on regular-file operations.
A virtual file on `/proc` or `/sys` can report `isFile() === true` with `size === 0` while streaming more bytes than expected; therefore, bounded incremental reads on the opened handle remain mandatory after `handle.stat()`.
