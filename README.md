# Financial Monitor

Personal financial-intelligence terminal (Muse space
`financial-intelligence-space`). This repository is a source snapshot
of the Muse canonical tree; the operating database (`app.db`) is
never committed.

## Build gate on a plain checkout (Windows included)

`bun run build:gate` runs the real static checks, formula checks,
routing checks, and P1 stability tests. The formula/routing/static
checks import only SDK-free modules, so they need no Muse-only
`@hatch/space-sdk` package (its `file:/opt/hatch/...` path in
`package.json` exists only inside Muse, which is why a plain
`bun install` fails outside Muse). The P1 stability test needs two
public packages, `drizzle-orm` and `zod`, at the versions pinned in
`package.json`. Install just those into a scratch folder and copy
them in — do not stub the SDK:

```powershell
git pull
$deps = "$env:TEMP\fm-gate-deps"
New-Item -ItemType Directory -Force $deps | Out-Null
Push-Location $deps
bun init -y
bun add drizzle-orm@0.45.2 zod@4.4.3
Pop-Location
New-Item -ItemType Directory -Force node_modules | Out-Null
Copy-Item -Recurse -Force "$deps\node_modules\drizzle-orm" node_modules\
Copy-Item -Recurse -Force "$deps\node_modules\zod" node_modules\
bun run build:gate
bun run check:research
```

Both commands must exit 0. `node_modules` is git-ignored; nothing
above changes tracked files. Type checking the full client/server
still requires the Muse SDK types and is done inside Muse.
