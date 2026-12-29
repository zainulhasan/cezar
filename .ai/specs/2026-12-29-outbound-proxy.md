# Outbound proxy for GitHub and issue trackers

## Problem

Behind a corporate proxy the GitHub tab half works and Jira and Linear do not: `gh` and `git`
read `HTTPS_PROXY`, Node's `fetch` reads nothing, and there is no SOCKS5 path or cockpit setting.

## Behaviour

- **Settings → Network** (workspace): on/off, type (HTTP, HTTPS, SOCKS5), host, port, username,
  password, bypass list, with Test, Save, Edit, Cancel and Remove. Off by default.
- While the saved proxy is off, `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` apply.
  While it is on, it wins over them.
- Covered: tracker reads, GitHub image/star/open-PR requests, and every cockpit-run `gh` and
  network `git` (`fetch`, `push`, `pull`, `clone`, `ls-remote`).
- Not covered: agents, check steps, webhooks (they pin a validated address), telemetry, the npm
  registry, git over SSH.
- Loopback is always direct. Bypass entries: domain (with subdomains), `host:port`, IP, CIDR,
  `*`; a pasted URL is reduced to its host. `git` and curl ignore a port.

## Decisions

- One launch boundary (`core/process-launch.ts`) sets the child variables, so no `gh`/`git` call
  site changes.
- The saved proxy never enters `process.env`, so agents do not inherit it or its password.
- Password sealed with the secrets data key in `~/.cezar/proxy.json` (`0600`); never returned by
  the API; reused only for the address and username it was saved with.
- Fail closed: an unreadable file or locked password blocks requests instead of going direct.
- Test sends one anonymous request each to `api.github.com` and `api.atlassian.com`, only on click.
- A paired phone cannot read or change the proxy.
- `undici` moves from 6 to 7 for its SOCKS5 agent (needs Node ≥ 20.18.1).

## Left out

- SOCKS4, PAC files, per-project proxies.
- Live reload in a second running cezar: it picks a change up on restart.
