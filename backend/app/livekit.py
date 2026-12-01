"""LiveKit access tokens.

LiveKit accepts standard HS256 JWTs signed with the project's API
secret, so tokens are minted manually with hmac/hashlib — no vendor SDK
required. Tokens are scoped to exactly one room and one identity, and
expire after 6 hours.
"""
import time

from .config import settings
from .security import jwt_sign


def livekit_configured() -> bool:
    return bool(settings.LIVEKIT_URL and settings.LIVEKIT_API_KEY and settings.LIVEKIT_API_SECRET)


def mint_room_token(room_name: str, identity: str, display_name: str) -> str:
    now = int(time.time())
    payload = {
        "iss": settings.LIVEKIT_API_KEY,
        "sub": identity,
        "name": display_name,
        "iat": now,
        "nbf": now,
        "exp": now + 6 * 3600,
        "video": {
            "room": room_name,
            "roomJoin": True,
            "canPublish": True,
            "canSubscribe": True,
            "canPublishData": True,
        },
    }
    return jwt_sign(payload, settings.LIVEKIT_API_SECRET)
