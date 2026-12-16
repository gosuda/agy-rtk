---
schema: odin-learning/v1
record_kind: solution
date: 2026-12-17
title: Probe loopback daemon identity directly without proxies, redirects, or loose matches
category: security-issues
module: local-proxy-health
problem_type: security_issue
component: loopback-probe
severity: high
symptoms:
  - Loopback health probe follows a foreign 302 redirect off the probed port or host
  - Ambient HTTP_PROXY routes localhost health checks to an external proxy
  - Slow streaming or non-HTTP TCP listeners misclassify as unreachable and trigger spurious daemon auto-start on an occupied port
  - Non-JSON or unrelated services containing a short substring pass health checks as the expected daemon
root_cause: wrong_api
resolution_type: code_fix
applies_when:
  - Probing a loopback HTTP endpoint to verify daemon identity before auto-starting a local service
  - Running inside environments that may set HTTP_PROXY, ALL_PROXY, or custom local gateways
tags:
  - ssrf
  - loopback
  - http-probe
  - proxy
  - service-identity
evidence: observed
---

# Probe loopback daemon identity directly without proxies, redirects, or loose matches

## Invariant

A loopback health probe that distinguishes a healthy owned daemon, a foreign listener, and an unused port must satisfy five rules.
First, use a direct low-level HTTP request bound to the validated loopback address without redirect following and without ambient environment proxy routing.
Second, reject non-200 status codes immediately and cap response body reads to a small fixed byte limit while destroying the socket on abort or overflow.
Third, verify an exact structured service identifier in parsed JSON rather than substring or header heuristics.
Fourth, when HTTP probing fails, run a short bounded TCP connect probe before classifying the port as unreachable, treating any accepting TCP listener as foreign.
Fifth, claim or auto-start a loopback target only when an explicit ownership configuration binds the daemon to that address and explicit non-zero port.

## Scope

This invariant applies to CLI tools and runtime hooks that check localhost HTTP daemons and optionally launch a local daemon when nothing listens.
It does not apply to general outbound HTTP clients that intentionally follow redirects or honor corporate `HTTP_PROXY` rules.

## Material Consequence

High-level HTTP clients follow `3xx` redirects by default and honor `HTTP_PROXY` when environment-proxy mode is enabled, allowing a foreign local listener to redirect probes to another port or an external host and allowing an external proxy to spoof local daemon health.
Reading an unbounded body before checking HTTP status lets a slow foreign server time out into `unreachable`, which triggers a spurious daemon start against an occupied port.
Missing a TCP fallback causes TLS, database, or raw TCP listeners on loopback to look unreachable instead of occupied.
Loose substring matching lets an unrelated local server impersonate the daemon and absorb sensitive traffic without warning.

## Enforcement

Isolate loopback probing in a dedicated module backed by direct `node:http` and `node:net` primitives with `agent: false`, explicit port validation, dual-stack `localhost` resolution (`127.0.0.1` and `[::1]`), a 64 KiB body cap, exact `service` matching, and explicit ownership gating.
Back it with live local-server tests covering:
- A `302` redirect listener (must not follow and must report `foreign_listener`).
- Ambient `HTTP_PROXY` with environment-proxy routing enabled (must bypass the proxy).
- A slow streaming foreign listener and an oversized body (must abort quickly as `foreign_listener`).
- A raw non-HTTP TCP listener (must report `foreign_listener` without spawning).
- An unrelated HTML or JSON listener containing the short product substring (must report `foreign_listener`).
- An unowned loopback base URL without matching bind config (must not warn or auto-start).

## Counterexample

If a loopback port hosts a foreign TCP server that accepts connections and immediately closes them before the TCP connect check completes, the port can still appear unreachable during that window.
If the user explicitly configures both the base URL and the daemon bind address to the same port occupied by another service, the probe still refuses to replace the listener and surfaces a `foreign_listener` warning for the user to resolve.
