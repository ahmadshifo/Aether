"""Overridable dependencies with one lazy existing Database engine per app."""

from fastapi import Depends, Request

from api.search_service import SearchService, SearchSettings
from database.connection import Database
from database.repository import FrameRepository
from processing.embedding_service import EmbeddingService


# ---------- FastAPI dependencies (shared objects for the routes) ----------

# API settings.
def get_settings(request: Request):
    return request.app.state.settings


# The clock (replaced in tests).
def get_clock(request: Request):
    return request.app.state.clock


# The database connection.
def get_database(request: Request):
    with request.app.state.database_lock:
        if request.app.state.database is None:
            request.app.state.database = Database()
        return request.app.state.database


# The frame repository.
def get_repository(database=Depends(get_database)):
    return FrameRepository.from_database(database)


# The embedding service (OpenAI) if configured.
def get_embedding_service():
    return EmbeddingService()


# Search settings.
def get_search_settings():
    return SearchSettings.from_env()


# The search service. Used by routes.search.
def get_search_service(repository=Depends(get_repository), embedding=Depends(get_embedding_service),
                       clock=Depends(get_clock), settings=Depends(get_search_settings)):
    return SearchService(repository, embedding, clock=clock, settings=settings)
