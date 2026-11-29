---
name: youtube-upload
description: Always use when automatically uploading a video to YouTube with subtitles, thumbnail, and metadata (title/description/tags). Uploads meetup, talk, and content videos via YouTube Data API v3. Trigger on requests like "upload to YouTube", "youtube upload", or "publish video".
license: Apache-2.0
---

# YouTube Upload

## Purpose

Automatically upload a video + subtitles (`.srt`) + thumbnail + metadata (title/description/tags) in one step via YouTube Data API v3. Uploading Korean subtitles enables YouTube to auto-translate into 100+ languages. Reusable for recurring content uploads.

> Store credential files in the user's home `.youtube/` folder (`client_secret.json`, `token.json`). This is outside the ADK root and must never be committed.

## Prerequisites

There are two paths. If you have **never created an OAuth client before**, follow "First-time setup". If you are **already using it on another PC**, follow "Continuing on another PC". Skipping the second path forces you to go through Google Cloud Console again on every new machine, which has caused blockers in the past.

### First-Time Setup (once per account)

1. **Google Cloud Console** -> Enable **YouTube Data API v3**
2. Configure **OAuth consent screen** -> Add your own YouTube account as a **Test user** (required for unverified apps)
3. **Credentials** -> **OAuth client ID** -> **Desktop app** -> Download `client_secret.json`
4. Place it in your home `.youtube/` folder
5. **Also store it in the vault** — copy it to `data-private` as `key/youtube-client-secret.json`, then lock the vault again (`secret-vault` skill). Doing this once saves setup on every future machine.
6. Run authentication: `python scripts/youtube_auth.py` — one-time browser login -> saves `.youtube/token.json` in your home folder

### Continuing on Another PC (once per machine)

1. Unlock the `data-private` vault (`secret-vault` skill; the human enters the password directly).
2. Copy `key/youtube-client-secret.json` -> `~/.youtube/client_secret.json` on that machine.
3. Run `python scripts/youtube_auth.py` — one-time browser login. Generate a fresh `token.json` per machine. Never put tokens in the vault — the client secret identifies the app, whereas the token grants direct account access.

No need to revisit Google Cloud Console. One OAuth client per app is enough.

## Workflow

### Step 1: Prepare the Metadata File
Write `description.md` with the following sections (parsed by the skill):
```
## Title
One-line video title
## Description
Multi-line description + chapters (00:00 ...) + links
## Tags
tag1, tag2, tag3
```

### Step 2: Upload
```bash
python scripts/youtube_upload.py \
  --video final.mp4 --srt ko.srt --thumb thumb.jpg \
  --desc description.md --privacy unlisted
```
**Always start with `--privacy unlisted`**, review the upload, then switch to `public` in YouTube Studio or via script.

## Key Files

| File | Purpose |
|------|---------|
| `scripts/youtube_auth.py` | OAuth authentication (once per machine, browser login) |
| `scripts/youtube_upload.py` | Upload video + subtitles + thumbnail + metadata |
| `scripts/youtube_privacy.py` | Change visibility after upload (`unlisted` -> `public`, etc.) |

You can change visibility manually in YouTube Studio, but the script is better for batch updates. It reads the current status first to preserve other fields such as `madeForKids` and updates only `privacyStatus`.

```bash
python scripts/youtube_privacy.py --ids VIDEO_ID1 VIDEO_ID2 --privacy public
```

## Notes

- **Never commit** credential files (home `.youtube/`). Share only via the vault.
- Use `unlisted` for videos shared by link. `private` videos are visible only to explicitly specified Google accounts and will not open via link alone.
- The Korean `.srt` subtitle file serves as the source for YouTube's automatic multilingual translation.
- Dependencies: `pip install --user google-api-python-client google-auth-oauthlib`
- Default category: `28` = Science & Technology
