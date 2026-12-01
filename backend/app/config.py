"""Configuration — every secret comes from an environment variable.

Nothing secret is ever hardcoded here. Locally the app falls back to a
local SQLite file and a clearly-marked development JWT secret; in
production (Render) all values are supplied through the dashboard.
"""
import os


def _get(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


class Settings:
    # Database: SQLite locally, Supabase Postgres on Render via DATABASE_URL.
    DATABASE_URL: str = _get("DATABASE_URL", "sqlite:///./duora.db")

    # Auth
    JWT_SECRET: str = _get("JWT_SECRET", "dev-only-change-me-in-production")
    JWT_ALG: str = "HS256"
    JWT_TTL_HOURS: int = 24 * 7

    # LiveKit (Study Date video) — server-side only.
    LIVEKIT_URL: str = _get("LIVEKIT_URL")
    LIVEKIT_API_KEY: str = _get("LIVEKIT_API_KEY")
    LIVEKIT_API_SECRET: str = _get("LIVEKIT_API_SECRET")

    # Groq (AI assistant) — server-side only.
    GROQ_API_KEY: str = _get("GROQ_API_KEY")
    GROQ_MODEL: str = _get("GROQ_MODEL", "openai/gpt-oss-120b")
    GROQ_MODEL_FALLBACK: str = _get("GROQ_MODEL_FALLBACK", "openai/gpt-oss-20b")

    # Supabase — banked for the production port (Storage/Auth). The app
    # itself runs on DATABASE_URL; these are surfaced (masked) in the
    # Integrations page so the deployment state is honest and visible.
    SUPABASE_URL: str = _get("SUPABASE_URL")
    SUPABASE_PUBLISHABLE_KEY: str = _get("SUPABASE_PUBLISHABLE_KEY")
    SUPABASE_SECRET_KEY: str = _get("SUPABASE_SECRET_KEY")

    # Google OAuth login — server-side only. PUBLIC_BASE_URL is needed
    # behind Render's proxy so the OAuth redirect_uri matches the one
    # registered in Google Cloud exactly.
    GOOGLE_CLIENT_ID: str = _get("GOOGLE_CLIENT_ID")
    GOOGLE_CLIENT_SECRET: str = _get("GOOGLE_CLIENT_SECRET")
    PUBLIC_BASE_URL: str = _get("PUBLIC_BASE_URL")

    # Uploads
    MAX_UPLOAD_BYTES: int = int(_get("MAX_UPLOAD_BYTES", str(15 * 1024 * 1024)))


settings = Settings()


def masked_tail(value: str) -> str:
    """Return a masked tail (last 4 chars) for display — never the value."""
    if not value:
        return ""
    return "••••" + value[-4:]
