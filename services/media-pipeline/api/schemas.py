"""Pydantic v2 public wire models; no database rows or private storage fields."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import (AwareDatetime, BaseModel, ConfigDict, Field, StrictInt, StrictStr,
                      field_serializer, field_validator, model_validator)

from processing.embedding_service import validate_text
from database.validation import as_utc


# Base of the request and response shapes (strict, no extra fields).
class PublicModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


# Body of POST /search (from the AI backend's memory_client).
class SearchRequest(PublicModel):
    model_config = ConfigDict(json_schema_extra={"examples": [{
        "session_id": "550e8400-e29b-41d4-a716-446655440000", "query": "What was written on the classroom door?",
        "mode": "recent", "limit": 5}]})
    session_id: UUID
    query: StrictStr = Field(description="Nonempty query; never silently truncated.")
    mode: Literal["latest", "recent", "history"]
    limit: Annotated[StrictInt, Field(ge=1, le=20)]

    # Refuses an empty query.
    @field_validator("query")
    @classmethod
    def meaningful_query(cls, value):
        value = validate_text(value)
        if not any(character.isalnum() for character in value):
            raise ValueError("Query must contain meaningful text.")
        return value


# A frame's public details (no file paths).
class FrameMetadata(PublicModel):
    frame_id: UUID
    session_id: UUID
    timestamp: AwareDatetime
    captured_at: AwareDatetime
    image_url: StrictStr
    caption: StrictStr
    ocr_text: StrictStr
    objects: list[StrictStr]

    # Times as UTC.
    @field_validator("timestamp", "captured_at", mode="before")
    @classmethod
    def utc(cls, value):
        # Reject numeric/video-relative offsets rather than interpreting them
        # as Unix times and silently manufacturing an absolute capture time.
        return as_utc(value)

    # Times as text ending in Z.
    @field_serializer("timestamp", "captured_at")
    def utc_wire(self, value):
        return value.isoformat().replace("+00:00", "Z")

    # Checks the fields agree.
    @model_validator(mode="after")
    def coherent_metadata(self):
        if self.timestamp != self.captured_at:
            raise ValueError("Timestamp aliases must describe the same instant.")
        if self.image_url != f"/api/v1/frames/{self.frame_id}/image":
            raise ValueError("Invalid public image URL.")
        return self


# One search result with its score.
class SearchFrame(FrameMetadata):
    relevance_score: Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]

    # Checks the score is a number.
    @field_validator("relevance_score", mode="before")
    @classmethod
    def numerical_score(cls, value):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("Relevance score must be numerical.")
        return value


# Reply of POST /search.
class SearchResponse(PublicModel):
    model_config = ConfigDict(json_schema_extra={"examples": [{"frames": []}]})
    frames: list[SearchFrame]


# Reply of GET /frames (timeline).
class TimelineResponse(PublicModel):
    model_config = ConfigDict(json_schema_extra={"examples": [{"frames": [], "next_cursor": None}]})
    frames: list[FrameMetadata]
    next_cursor: str | None


# Body of POST /frames/keep.
class KeepRequest(PublicModel):
    """Member 2 -> Member 3 after an answer: save the frames it used (AskResponse.evidence_frame_ids)."""
    session_id: UUID
    frame_ids: Annotated[list[UUID], Field(min_length=1, max_length=20)]


# Reply of POST /frames/keep.
class KeepResponse(PublicModel):
    accepted: list[UUID]
    missing: list[UUID]


# Reply of GET /health.
class HealthResponse(PublicModel):
    status: Literal["ok"] = "ok"
    service: Literal["aether-multimedia"] = "aether-multimedia"
    version: Literal["1.0.0"] = "1.0.0"


# The {code, message} inside an error reply.
class ErrorDetail(PublicModel):
    code: str
    message: str
    fields: list[str] = Field(default_factory=list)


# The {error: ...} reply.
class ErrorResponse(PublicModel):
    error: ErrorDetail
