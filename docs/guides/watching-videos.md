# Watching a video, not just reading it

A transcript has the words. A person watching also sees the slide, the demo and the look on someone's face, and hears the music and the sarcasm. `--mode video` ("Watch it" in the web app) writes those down as timed notes next to the transcript:

```sh
vid2context "https://www.youtube.com/watch?v=jNQXAC9IVRw" --mode video --format markdown
```

| Note | What it holds |
|---|---|
| `slide`, `code`, `chart`, `ocr` | text on screen, copied |
| `description` | the setting, people and objects |
| `action` | what happens, who does what |
| `sound` | music, effects, applause, silence |
| `mood` | tone of voice, emotion, energy, tension |

The notes are in `visual` in the JSON, and in the text, Markdown and pack output. The transcript still comes from the captions when there are any, because they are more exact. Without captions the model writes one, or speech-to-text does.

## Which model watches

Set one key and it is used. With several, they are tried in this order.

| Key | Sees | Hears | Cost | Good for |
|---|---|---|---|---|
| `GEMINI_API_KEY` ([get one](https://aistudio.google.com/apikey)) | yes | yes | free tier | Best start. Takes a YouTube link directly, so nothing is downloaded and long videos work. The free tier allows 8 hours of YouTube video a day |
| `OPENROUTER_API_KEY` ([get one](https://openrouter.ai/keys)) | yes | with some models | free models | Picks the best free video model in OpenRouter's live list, those that hear first. `OPENROUTER_VIDEO_MODEL` picks any other: Qwen, GLM, Kimi, MiniMax, Gemini |
| `NVIDIA_API_KEY` ([get one](https://build.nvidia.com)) | yes | yes | free for development | Nemotron 3 Nano Omni |
| `VIDEO_BASE_URL` + `VIDEO_MODEL` | yes | `VIDEO_HEARS_AUDIO=1` | your server | Your own machine, or any hosted API that takes `video_url`. See below |
| none | on-screen text, and a few described frames | no | free | Works with no setup. Local OCR reads up to 40 frames, and a keyless vision model describes up to five when its rate limit allows |

ChatGPT, Claude and Grok take pictures, not video. With `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `XAI_API_KEY` they read sampled frames instead: on-screen text and what each picture shows, but no sound. Each frame is a paid request, at most 40 per video. See [visual-notes.md](visual-notes.md).

Everything except Gemini with a YouTube link needs the Node version (CLI, MCP server or your own server) with ffmpeg, which is downloaded when missing on Linux, and yt-dlp for links.

## Your own files

`vid2context ./clip.mp4 --mode video` watches a file on your computer. In the web app, pick "Watch it" and drop the video in: it is sent as it is, not reduced to audio, so it has to fit the server's upload limit (100 MB unless `VID2CONTEXT_MAX_UPLOAD_MB` says otherwise). Over HTTP, send it to `POST /api/v1/uploads`, then read `GET /api/v1/context?url=upload:<sha256>&mode=video`. This needs the Node server. The Cloudflare version only transcribes uploads.

## Bring your own key

- **Command line and MCP:** put the key in `.env` or the environment.
- **Web app:** Settings, Provider keys. Turn on "Send my keys with requests" to use them on a hosted server. They stay in your browser and go along with your own requests only.
- **HTTP API:** send `X-Vid2Context-Keys: {"GEMINI_API_KEY":"..."}`. The server uses it for that request and does not store or log it.

On vid2context.com, watching works with your own Gemini key and YouTube links.

## On your own machine, free and private

Any server with an OpenAI-compatible API that takes video works. With [vLLM](https://docs.vllm.ai):

```sh
VIDEO_BASE_URL=http://localhost:8000/v1
VIDEO_MODEL=Qwen/Qwen2.5-Omni-7B
VIDEO_HEARS_AUDIO=1
```

llama.cpp's server takes video too, and Gemma 4 E2B (about 3.5 GB) also hears:

```sh
llama-server -hf ggml-org/gemma-4-E2B-it-GGUF -c 16384 --video-fps 1

VIDEO_BASE_URL=http://localhost:8080/v1
VIDEO_MODEL=gemma-4-E2B-it
VIDEO_SERVER=llama.cpp
VIDEO_HEARS_AUDIO=1
```

A server on this machine or a private network counts as local, so it also runs under `--policy local-only`. Any other address counts as paid.

## Long videos

- Gemini watches in stretches of 30 minutes, or 15 when it also writes the transcript. Frames are read at low detail in videos over 10 minutes; `GEMINI_VIDEO_RESOLUTION=high` reads small text better and costs about three times the tokens.
- The others get 2-minute clips, one request each, at most 15 (30 minutes). `VIDEO_MAX_CLIPS` raises that. OpenRouter limits free models to a number of requests a day.
- If a later stretch fails, the notes so far are kept and `attempts` says which part was not watched.
- Over HTTP a request may take 5 minutes (`VID2CONTEXT_REQUEST_TIMEOUT_MS`). Use [jobs](jobs.md) for long videos.

## What leaves your machine

The link goes to Google with Gemini. The video itself, at 480p or lower, goes to the service whose key you set. Google may use free-tier content to improve its products, and free OpenRouter models may log what you send; some only work once you allow that in its privacy settings. With no key, frames go to OVH's keyless service; `VID2CONTEXT_KEYLESS=0` or `--policy local-only` prevents it.

## How far to trust it

Notes are a model's impression. `mood` is an interpretation, not a fact about a person, and small text or fast action can be missed between frames. A model that was not given the sound is never asked about it. Check the timestamp before you quote.

## What has been tested

As of 2026-12-16, without any key: the no-key path, run on a YouTube video and a local file; downloading and cutting clips with sound; Gemini's acceptance of the request format; and every service's answer to a wrong key. **No successful answer from a hosted or self-hosted video model has been seen yet.** With a key set, this checks one:

```sh
LIVE=1 npx vitest run providers/video-understanding/test/live.test.ts
```
