# Waypoint 2026-12-05: LiveKit SFU + token server autostart baseline

Baseline commit: `20b9b5b` (Start LiveKit SFU alongside token server in Manager `--autostart`).
Git tag: `waypoint-2026-12-05` (the commit that adds this file).
Taken before the Friends / Party / Channel Invite features.

## Verified working baseline

### Production
- `https://proxnode.co.nz` (host `192.168.88.219`).
- Auto-deploys from `origin/main` through `ProxNode-AutoDeploy-Loop`. The loop and its `auto-deploy.ps1` are not in this repository.

### Process stack
- `ProxNodeServerManager.exe --autostart` calls `StartServer()`, which starts both:
  - LiveKit SFU on port `7880` (`C:\livekit\livekit-server.exe`)
  - Node/TypeScript token and mesh API server on port `3001` (`src/index.ts`)
- Both sit behind Caddy. The token server alone still answers `/token` and `/health` while the `/livekit` upstream is down, so a healthy `/health` does not prove that clients can connect.

### Features
- Multi-channel hierarchy: `Region -> Primary Category -> Server -> Sub-Category -> Voice Channel`
- Ed25519 leases (`lease.ed25519.pem`, not committed)
- Retention rules for empty folders and sub-categories
- Live WebRTC SFU room routing

## Checks run when this waypoint was written
- `npx tsc --noEmit`: no errors
- `GET https://proxnode.co.nz/health`: HTTP 200, status `online`
- `GET https://proxnode.co.nz/livekit/`: HTTP 200

`tests/integration.js` was not run. The production, autostart and feature items above are the recorded baseline and were not all re-tested for this file.

## Returning to this point
```
git switch -c restore-waypoint waypoint-2026-12-05
```
This restores tracked files only. Keys and runtime data listed in `.gitignore` are not part of the tag.
