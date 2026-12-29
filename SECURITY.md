# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| Latest  | ✅        |

Only the latest release on npm receives security fixes. Please update before reporting.

## Reporting a Vulnerability

**Do not file a public GitHub issue for security vulnerabilities.**

Report security issues by emailing **hin.ww1290@gmail.com** with the subject line:

```
[cc-skill-trace] Security: <short description>
```

Please include:
- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept
- Any suggested remediation (optional)

You will receive an acknowledgement within **48 hours** and a status update within **7 days**.

## Scope

This tool runs locally on the user's machine and processes only:
- Claude Code session logs from `~/.claude/projects/`
- A local event store at `~/.cc-skill-trace/events.jsonl`

It does **not** transmit any data externally by default. The HTML report loads Chart.js from jsDelivr CDN. If you configure `config.json`'s `webhookUrl` (or `CC_WEBHOOK_URL`), every captured event is POSTed to that URL as JSON — this is opt-in and unset by default.

## Known Security Considerations

- **`CC_PROJECTS_DIR` / `CC_STORE_DIR`**: these environment variables control where the CLI scans for session logs and stores events. They are set by the same user running the CLI, so there is no privilege escalation, but as defense in depth the scan directory is resolved with `~` expansion and rejects `/etc`, `/sys`, `/proc` and `/dev` outright (#147).
- **Concurrent writes**: hooks run as separate processes, and recording an outcome or running a scan rewrites `events.jsonl`. All writers take a lock file (`events.jsonl.lock`) in the store directory, so they can't corrupt or overwrite each other's events. A lock left behind by a crashed process is taken over automatically. To never stall your session, a hook that can't get the lock within 2 seconds appends its event without it.
- **Trigger messages**: by default, the text of the user message that preceded a skill invocation is stored locally and may appear in the HTML report. Use `--redact` / `redactTriggerMessages` in `config.json`, or `--no-capture` on `scan`, if that content is sensitive.

## Out of Scope

- Vulnerabilities in Claude Code itself
- Issues requiring physical access to the user's machine
- Social engineering attacks
