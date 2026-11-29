---
name: transcribe
description: Always use when transcribing audio or video files into text or subtitles (srt/vtt). Use for requests like "transcribe", "extract subtitles", "dialogue timestamps", "transcribe meeting recording", "check video dialogue", "speech recognition", "STT", or when verifying whether shorts/video dialogue matches a script down to timestamps. Defaults to the gateway (any-llm compatible, /v1/audio/transcriptions; deducts credits via per-server keys); uses Azure AI Services directly (Azure credits) for subtitles and speaker diarization. Never uses external paid APIs.
license: Apache-2.0
---

# Transcribe

Scope: shared. Instance-specific values (Azure region/account, gateway URL, key environment variable names) live exclusively in `config/transcribe.json` at the repository root (see `config.example.json`).

## Two Paths

| Path | When to Use | Billing | Output |
|------|-------------|---------|--------|
| `gateway` | Default. When plain text is enough and a gateway key exists for the server | Gateway account credits (tracked per server) | Text, duration, cost |
| `azure` | Subtitles (`srt`/`vtt`), `json`, speaker diarization, or when no gateway key is configured | Azure AI Services account (service credits) | Per-segment timestamps, speaker, text |

This adapter's gateway `/v1/audio/transcriptions` endpoint handles plain-text responses. Once it supports segment-level timestamps, subtitle generation will also move to the gateway.

## Commands

```bash
T=.agents/skills/transcribe/scripts/transcribe.mjs

node $T meeting.m4a                               # Plain text (default Korean)
node $T shorts.mp4 --format srt --out shorts.srt  # Video -> subtitles (extracts audio with ffmpeg)
node $T interview.wav --diarize 2 --format vtt    # Diarize 2 speakers
node $T a.wav b.wav --locale ko-KR,en-US          # Multiple files, mixed languages
node $T a.wav --backend azure --format json       # Raw response verbatim
```

- Prints a one-line summary of the selected path and reason to stderr at startup, and a one-line summary of duration and cost on completion.
- Keys: Gateway reads from an environment variable (`gateway.key_env`). Azure falls back to `az` CLI login credentials on the fly if `key_env` is unset. No key is ever printed to stdout or written to disk.
- Non-audio files (`mp4`, `mov`, etc.) are converted to 16 kHz mono WAV before sending, and the temporary file is deleted afterward.
- Single-file limits follow Azure Fast Transcription limits (under 2 hours and 300 MB). Split longer files with `ffmpeg`.

## Per-Server Credits

Each server (instance) must have its own gateway key so usage is tracked per server. Issuing a key is a gateway operations change and follows that instance's operations approval process. While no key is available, requests route through the `azure` path and usage is aggregated under the Azure account.

## Inside the App (Shell)

This skill is for servers and workspaces. In-app speech recognition prefers on-device options first: browser speech recognition when available (free), then local models (GPU/CPU), and finally the gateway if neither is available. The Linux WebKit shell does not support browser speech recognition.

Test: `node --test .agents/skills/transcribe/scripts/transcribe.test.mjs`
