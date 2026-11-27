# Noxio Image API

A local API for generating images from scripts, in OpenAI's format. It runs while Noxio is open, including when minimised to the tray, at `http://127.0.0.1:11200/v1`. It only accepts local, non-browser requests and needs no API key (OpenAI SDKs require one, so pass any string).

Noxio queues every request and runs one image at a time. Images are saved to `<install dir>/outputs/api`, each with a `.json` file holding its seed and full settings.

## Queue a job (recommended for batches)

```bash
curl http://127.0.0.1:11200/v1/images/jobs \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Overhead flat lay product photograph of the earrings from the reference image",
    "reference_images": ["C:/photos/earring.jpg"],
    "aspect_ratio": "4:5",
    "quality": "standard",
    "n": 4,
    "seed": 1234
  }'
```

This returns `202` with the job straight away. Poll it, then read the results:

```bash
curl http://127.0.0.1:11200/v1/images/jobs/imgjob_abc123
```

```json
{
  "id": "imgjob_abc123",
  "object": "image.job",
  "status": "succeeded",
  "queue_position": null,
  "progress": { "completed": 4, "total": 4 },
  "images": [
    {
      "index": 0,
      "path": "E:\\Noxio\\outputs\\api\\noxio_imgjob_abc123_1_1234.png",
      "url": "http://127.0.0.1:11200/v1/images/files/noxio_imgjob_abc123_1_1234.png",
      "seed": 1234,
      "settings": { "prompt": "...", "model": "FLUX.2-klein-9b-fp8", "aspect_ratio": "4:5", "width": 896, "height": 1120, "quality": "standard", "steps": 8, "seed": 1234, "reference_images": ["C:/photos/earring.jpg"] }
    }
  ],
  "error": null
}
```

`status` is `queued`, `running`, `succeeded`, `failed` or `cancelled`. A batch stops at its first failure and keeps the images it already saved. Job records live in memory, so they are gone after Noxio restarts; the files and their `.json` remain.

| Endpoint | Purpose |
|---|---|
| `POST /v1/images/jobs` | Queue a job |
| `GET /v1/images/jobs` | List known jobs |
| `GET /v1/images/jobs/{id}` | Job status and results |
| `DELETE /v1/images/jobs/{id}` | Cancel. A queued job stops at once; a running one stops after its current image |
| `GET /v1/images/files/{name}` | Download a saved image |
| `GET /v1/models` | The active image model |

## Request fields

| Field | Default | Notes |
|---|---|---|
| `prompt` | required | |
| `n` | `1` | 1 to 100 |
| `reference_images` | none | Up to 4 file paths or base64 data URLs (`.png`, `.jpg`, `.jpeg`, `.webp`). Models other than FLUX.2 Klein accept 1 |
| `aspect_ratio` | `1:1` | `1:1`, `4:5`, `3:4`, `16:9`. Models other than FLUX.2 Klein are square only |
| `size` | | OpenAI-style alternative to `aspect_ratio`: `1024x1024`, `896x1120`, `880x1168`, `1360x768` |
| `quality` | `standard` | `draft`, `standard`, `high`. OpenAI's `low`, `medium` and `auto` also work |
| `seed` | random | Image `i` in a batch uses `seed + i`. Reusing a seed with the same settings reproduces an image |
| `model` | active model | Noxio uses the model chosen in Settings; any other value is rejected |

## OpenAI-compatible endpoints

`POST /v1/images/generations` and `POST /v1/images/edits` go through the same queue but hold the request open until the images are done. Use them with existing OpenAI clients. `edits` takes multipart `image` or `image[]` files as references; masks aren't supported.

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:11200/v1", api_key="noxio", timeout=3600)
result = client.images.generate(
    prompt="A candid street photo",
    size="896x1120",
    extra_body={"seed": 1234},
)
```

`response_format` is `b64_json` (default) or `url`. Each item in `data` also has `path`, `seed` and `settings`.

## Errors

Errors use OpenAI's shape: `{ "error": { "message", "type", "code", "param" } }`. A failed job reports `{ "code", "message" }` in its `error` field.

| `code` | Meaning | What a script should do |
|---|---|---|
| `invalid_request` | A field is wrong; `param` names it | Fix the request |
| `model_not_loaded` | The image model isn't set up or its files are missing | Stop, and download the model in Noxio |
| `out_of_vram` | The GPU ran out of memory | Free the GPU or use a smaller size, then retry |
| `gpu_unavailable` | Game mode is reserving the GPU | Retry later |
| `service_unavailable` | ComfyUI wouldn't start or stopped responding | Retry once, then stop |
| `generation_timeout` | An image took over 15 minutes | Stop and check Noxio |
| `generation_failed` | Any other generation error | Stop and read `message` |
| `cancelled` | The job was cancelled, or game mode took the GPU | Resubmit if still wanted |

## Sharing the GPU

While the queue has work, the GPU belongs to image generation, so local chat is unavailable until it finishes. Generating from the Create panel during a batch reports that a job is in progress. Turning on game mode cancels the running job and everything queued.
