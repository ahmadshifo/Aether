"""Public database/storage errors never include SQL parameters or passwords."""


# Base of the database errors.
class DatabaseError(RuntimeError):
    pass


# Bad database settings.
class DatabaseConfigurationError(DatabaseError):
    pass


# Can't reach MySQL.
class DatabaseConnectionError(DatabaseError):
    pass


# A repository operation failed.
class RepositoryError(DatabaseError):
    pass


# The frame was already saved. Caught by live_service.keep_frames.
class DuplicateFrameError(RepositoryError):
    pass


# The image could not be written or read.
class ImageStorageError(RepositoryError):
    pass


# Used by the repository.
class StorageConsistencyError(RepositoryError):
    """A commit or filesystem outcome needs explicit local recovery."""
