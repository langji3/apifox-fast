---
name: apifox-fast
description: Speed up Apifox CLI work. Use when reading, comparing, validating or writing many Apifox endpoints/schemas, when apifox CLI calls are slow or time out (about 21s) behind a TUN/Fake-IP proxy such as FlClash/Clash, or when the user asks for an Apifox snapshot, batch sync or direct-connect check.
---

# Apifox Fast

Accelerates the official `apifox` CLI. It adds no new Apifox capability: it makes the same reads and writes faster and safer. Follow the project's own workflow for requirements, branches, specs and API contract decisions; this skill only executes Apifox operations.

Script: `scripts/apifox-batch.mjs` next to this file (call it `$BATCH`). Run with `node "$BATCH" <command>`. Requires Node 18+ and a logged-in `apifox` CLI (`apifox auth login`). On Windows the direct-connect proxy compiles once with Go (`go build`); without Go it silently falls back to normal networking.

## Rules

- Reads are free to run. Writes (`apply` without `--dry-run`) need the user's explicit approval of the exact project, branch and operation list immediately before running. Always show a `--dry-run` result first.
- Never print, read or store Apifox tokens. Never delete, clean a module, merge a branch or import-overwrite unless separately and explicitly authorized.
- Write operations are never auto-retried. A timeout is `unknown`, not `failed`: verify the remote state before doing anything else.
- Prefer an AI/feature branch (`--branch`). Writing the main branch needs authorization for that exact target.
- Payloads must come from verified contracts. Mark uncertain fields as 待确认 and leave them out of writes.

## Commands

| Command | Use |
| --- | --- |
| `probe` | Check direct-connect, CLI version and login. Run first when anything is slow. |
| `snapshot --project <id> [--branch <b>] [--index <file>] [--extract-ids a,b --extract-dir <dir>]` | One export call returns the endpoint/schema folder trees with real folder IDs, all endpoints/schemas and a `contractDigest` per item. Use it instead of looping `endpoint get`. |
| `validate --manifest <file>` or `--schema <key> --files a.json,b.json` | Validate many payloads in-process against cached `cli-schema`. |
| `apply --manifest <file> --dry-run` | Validate, compare baselines, show what would run. No writes. |
| `apply --manifest <file> [--concurrency 5] [--record <file>]` | Execute after approval, then batch read-back. |
| `proxy [--listen 127.0.0.1:18999]` | Start the direct-connect proxy for manual `apifox ... --api-base-url <url>` calls. |

Common flags: `--project`, `--branch`, `--concurrency` (default 5, max 8), `--no-direct` (skip the proxy), `--ifindex <n>` (force a network adapter), `--verbose`.

## Workflow

1. `probe`. If `directProxy.active` is false, work still proceeds over normal networking.
2. `snapshot` the target project/branch. Match endpoints by known ID or a unique `METHOD /path`; match schemas by ID or unique name. Zero or multiple unexpected matches are conflicts, not permission to guess.
3. Build payload files and a manifest ([manifest format](references/manifest.md)). Put `expectedBaselineDigest` (from the snapshot's `contractDigest`) on every update so remote edits made after planning are detected.
4. `validate`, then `apply --dry-run`. Present the plan: project, branch, folder mapping, per-operation create/update/skip and payload scope.
5. After explicit approval, run `apply`. Report `verified`, `failed`, `unknown` and `blocked` separately, plus the exact next recoverable step.

If `apply` reports `remote_changed_since_plan`, re-run `snapshot`, replan and ask again. Do not force the write.

## Limits

- `snapshot` data comes from Apifox export, which omits `updatedAt`/editor fields. Digests cover contract content only.
- In-process validation relies on the CLI's own `cli-schema`; if a schema cannot be compiled the script falls back to `apifox cli-schema validate` per file.
- Direct connect uses the Windows `IP_UNICAST_IF` option and DoH (AliDNS). It does nothing on macOS/Linux and cannot help if the physical network itself is down.
