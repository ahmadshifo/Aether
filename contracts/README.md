# API contracts

The source of truth for how the phone, the AI backend, the media pipeline and the
dashboard talk to each other.

| File | Covers |
| --- | --- |
| [`api-v1.yaml`](api-v1.yaml) | The shared REST API (`/api/v1`) used by every part (OpenAPI) |
| [`media-v1.yaml`](media-v1.yaml) | Live video: stream names, WHIP / WHEP / RTSP paths, resolution and codec |
| [`fixtures/`](fixtures/) | Realistic sample requests and responses, for testing one part without the others |

Rules: JSON in `snake_case`, UTF-8, UUIDs, UTC ISO 8601 times, and errors shaped as
`{"error": {"code", "message"}}`. Read the contract before writing an endpoint or a
client, and change it only after the affected teammates agree.
