"""Duora — FastAPI application.

Single web service: the API lives under /api, the static SPA is served
at /. Every sensitive operation authorises server-side against the
stored rows — client-supplied user ids, durations and ownership claims
are never trusted.
"""
import csv
import io
import json
import os
import secrets
import string
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from . import ai as ai_mod
from . import models
from .config import masked_tail, settings
from .db import Base, engine, get_db
from .livekit import livekit_configured, mint_room_token
import httpx
import urllib.parse
from .security import create_access_token, decode_access_token, hash_password, verify_password

Base.metadata.create_all(bind=engine)

app = FastAPI(title="Duora", version="1.0.0")

FRONTEND_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"

SESSION_TYPES = [
    "Individual Study", "Deep Work", "Pomodoro", "Study Date",
    "Revision", "Practice", "Reading",
]
POMODORO_PRESETS = {"25/5": (25, 5), "50/10": (50, 10), "90/15": (90, 15)}

ACHIEVEMENTS = [
    ("first_session", "First Study Session"),
    ("hours_10", "First 10 Study Hours"),
    ("hours_50", "50 Study Hours"),
    ("hours_100", "100 Study Hours"),
    ("streak_7", "Seven-Day Streak"),
    ("streak_30", "Thirty-Day Streak"),
    ("first_study_date", "First Study Date"),
    ("study_dates_10", "Ten Study Dates"),
    ("first_shared_goal", "First Shared Goal"),
    ("combined_100", "100 Combined Study Hours"),
]


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc).isoformat()


# ---------------------------------------------------------------- auth

def get_current_user(request: Request, db: DbSession = Depends(get_db)) -> models.User:
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise HTTPException(401, "Not authenticated")
    payload = decode_access_token(auth[7:])
    if not payload:
        raise HTTPException(401, "Invalid or expired token")
    user = db.get(models.User, int(payload["sub"]))
    if not user:
        raise HTTPException(401, "User not found")
    return user


def couple_of(db: DbSession, user: models.User):
    """Return (couple, partner_user_or_None) for the user's workspace."""
    member = db.query(models.CoupleMember).filter(
        models.CoupleMember.user_id == user.id
    ).first()
    if not member:
        return None, None
    couple = db.get(models.Couple, member.couple_id)
    partner_member = (
        db.query(models.CoupleMember)
        .filter(
            models.CoupleMember.couple_id == couple.id,
            models.CoupleMember.user_id != user.id,
        )
        .first()
    )
    partner = db.get(models.User, partner_member.user_id) if partner_member else None
    return couple, partner


def notify(db: DbSession, user_id: int, text: str) -> None:
    db.add(models.Notification(user_id=user_id, text=text))
    db.commit()


def public_user(user: models.User) -> dict:
    return {"id": user.id, "email": user.email, "name": user.name}


# ------------------------------------------------------------- sessions

def session_seconds(s: models.StudySession, now: datetime | None = None) -> float:
    """Authoritative duration, derived only from stored timestamps."""
    if s.manual_seconds is not None:
        return float(s.manual_seconds)
    if s.status == "discarded":
        return 0.0
    now = now or utcnow()
    end = s.ended_at or now
    total = (end - s.started_at).total_seconds()
    paused = float(s.paused_seconds or 0.0)
    if s.pause_started_at and s.status == "paused":
        paused += (now - s.pause_started_at).total_seconds()
    elif s.pause_started_at and s.ended_at:
        paused += (s.ended_at - s.pause_started_at).total_seconds()
    return max(0.0, total - paused)


def ended_sessions(db: DbSession, user_id: int):
    return (
        db.query(models.StudySession)
        .filter(
            models.StudySession.user_id == user_id,
            models.StudySession.status == "ended",
        )
        .all()
    )


def total_seconds_for(db: DbSession, user_id: int) -> float:
    return sum(session_seconds(s) for s in ended_sessions(db, user_id))


def study_dates_set(db: DbSession, user_id: int) -> set:
    days = set()
    for s in ended_sessions(db, user_id):
        if session_seconds(s) > 0:
            days.add(s.started_at.date())
    return days


def current_streak(db: DbSession, user_id: int, min_seconds: float = 60) -> int:
    """Consecutive days (ending today or yesterday) with at least
    `min_seconds` of completed study. The rule is transparent and is
    also shown in the UI."""
    per_day: dict = {}
    for s in ended_sessions(db, user_id):
        d = s.started_at.date()
        per_day[d] = per_day.get(d, 0.0) + session_seconds(s)
    qualifying = {d for d, secs in per_day.items() if secs >= min_seconds}
    streak, cursor = 0, utcnow().date()
    if cursor not in qualifying:
        cursor -= timedelta(days=1)
    while cursor in qualifying:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


def award(db: DbSession, user: models.User, couple_id: int | None, key: str) -> bool:
    exists = (
        db.query(models.UserAchievement)
        .filter(
            models.UserAchievement.user_id == user.id,
            models.UserAchievement.achievement_key == key,
        )
        .first()
    )
    if exists:
        return False
    db.add(models.UserAchievement(user_id=user.id, couple_id=couple_id, achievement_key=key))
    db.add(models.PointsEvent(user_id=user.id, points=20, reason=f"Achievement: {key}"))
    db.commit()
    label = dict(ACHIEVEMENTS).get(key, key)
    notify(db, user.id, f"Achievement unlocked: {label}")
    return True


def check_achievements(db: DbSession, user: models.User) -> None:
    couple, partner = couple_of(db, user)
    couple_id = couple.id if couple else None
    sessions = ended_sessions(db, user.id)
    if sessions:
        award(db, user, couple_id, "first_session")
    hours = total_seconds_for(db, user.id) / 3600
    if hours >= 10:
        award(db, user, couple_id, "hours_10")
    if hours >= 50:
        award(db, user, couple_id, "hours_50")
    if hours >= 100:
        award(db, user, couple_id, "hours_100")
    streak = current_streak(db, user.id)
    if streak >= 7:
        award(db, user, couple_id, "streak_7")
    if streak >= 30:
        award(db, user, couple_id, "streak_30")
    if couple:
        rooms = db.query(models.StudyRoom).filter(
            models.StudyRoom.couple_id == couple.id
        ).count()
        if rooms >= 1:
            award(db, user, couple_id, "first_study_date")
        if rooms >= 10:
            award(db, user, couple_id, "study_dates_10")
        shared_goals = db.query(models.Goal).filter(
            models.Goal.couple_id == couple.id, models.Goal.scope == "couple"
        ).count()
        if shared_goals >= 1:
            award(db, user, couple_id, "first_shared_goal")
        if partner:
            combined = (total_seconds_for(db, user.id) + total_seconds_for(db, partner.id)) / 3600
            if combined >= 100:
                award(db, user, couple_id, "combined_100")


def grow_plant(db: DbSession, couple_id: int | None, energy: int = 1) -> None:
    if not couple_id:
        return
    plant = db.query(models.PlantProgress).filter(
        models.PlantProgress.couple_id == couple_id
    ).first()
    if not plant:
        plant = models.PlantProgress(couple_id=couple_id, energy=0)
        db.add(plant)
    plant.energy += energy
    plant.updated_at = utcnow()
    db.commit()


# ------------------------------------------------------------ auth API

class AuthIn(BaseModel):
    email: str
    password: str
    name: str | None = None


@app.get("/health")
def health():
    return {"status": "ok", "service": "duora"}


@app.post("/api/auth/register")
def register(body: AuthIn, db: DbSession = Depends(get_db)):
    email = body.email.strip().lower()
    if "@" not in email or len(body.password) < 6:
        raise HTTPException(400, "Valid email and a password of 6+ characters are required")
    if db.query(models.User).filter(models.User.email == email).first():
        raise HTTPException(409, "An account with this email already exists")
    user = models.User(
        email=email,
        name=(body.name or email.split("@")[0]).strip(),
        password_hash=hash_password(body.password),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return {"token": create_access_token(user.id, user.email), "user": public_user(user)}


@app.get("/api/auth/providers")
def auth_providers():
    return {"google": bool(settings.GOOGLE_CLIENT_ID and settings.GOOGLE_CLIENT_SECRET),
            "email_password": True}


def _public_base(request: Request) -> str:
    if settings.PUBLIC_BASE_URL:
        return settings.PUBLIC_BASE_URL.rstrip("/")
    return str(request.base_url).rstrip("/")


@app.get("/api/auth/google/start")
def google_start(request: Request):
    if not (settings.GOOGLE_CLIENT_ID and settings.GOOGLE_CLIENT_SECRET):
        raise HTTPException(503, "Google login is not configured on this server yet")
    state = secrets.token_urlsafe(24)
    params = {
        "client_id": settings.GOOGLE_CLIENT_ID,
        "redirect_uri": f"{_public_base(request)}/api/auth/google/callback",
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "access_type": "online",
        "prompt": "select_account",
    }
    resp = RedirectResponse(
        "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode(params)
    )
    resp.set_cookie("duora_oauth_state", state, max_age=600, httponly=True, samesite="lax")
    return resp


@app.get("/api/auth/google/callback")
def google_callback(request: Request, code: str = "", state: str = "",
                    db: DbSession = Depends(get_db)):
    def fail(msg: str):
        return RedirectResponse(f"/?auth_error={urllib.parse.quote(msg)}")
    if not (settings.GOOGLE_CLIENT_ID and settings.GOOGLE_CLIENT_SECRET):
        return fail("Google login is not configured on this server yet")
    if not code:
        return fail("Google did not return an authorisation code")
    if not state or state != request.cookies.get("duora_oauth_state", ""):
        return fail("Login session expired or mismatched — please try again")
    redirect_uri = f"{_public_base(request)}/api/auth/google/callback"
    try:
        with httpx.Client(timeout=20) as client:
            tok = client.post("https://oauth2.googleapis.com/token", data={
                "code": code,
                "client_id": settings.GOOGLE_CLIENT_ID,
                "client_secret": settings.GOOGLE_CLIENT_SECRET,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            })
            tok.raise_for_status()
            access_token = tok.json().get("access_token", "")
            info = client.get("https://openidconnect.googleapis.com/v1/userinfo",
                              headers={"Authorization": f"Bearer {access_token}"})
            info.raise_for_status()
            profile = info.json()
    except Exception:
        return fail("Could not verify your Google sign-in — please try again")
    email = (profile.get("email") or "").strip().lower()
    if not email or not profile.get("email_verified"):
        return fail("Your Google account email is not verified")
    user = db.query(models.User).filter(models.User.email == email).first()
    if not user:
        user = models.User(
            email=email,
            name=(profile.get("name") or email.split("@")[0]).strip(),
            # Google accounts have no Duora password; store an unusable
            # random hash so password login cannot be guessed into it.
            password_hash=hash_password(secrets.token_urlsafe(32)),
        )
        db.add(user)
        db.commit()
        db.refresh(user)
    jwt_token = create_access_token(user.id, user.email)
    resp = RedirectResponse(f"/#token={jwt_token}")
    resp.delete_cookie("duora_oauth_state")
    return resp


@app.post("/api/auth/login")
def login(body: AuthIn, db: DbSession = Depends(get_db)):
    user = db.query(models.User).filter(
        models.User.email == body.email.strip().lower()
    ).first()
    if not user or not verify_password(body.password, user.password_hash):
        raise HTTPException(401, "Invalid email or password")
    return {"token": create_access_token(user.id, user.email), "user": public_user(user)}


@app.get("/api/me")
def me(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    try:
        privacy = json.loads(user.privacy or "{}")
    except Exception:
        privacy = {}
    return {
        "user": public_user(user),
        "theme": user.theme,
        "daily_goal_minutes": user.daily_goal_minutes,
        "privacy": privacy,
        "couple_id": couple.id if couple else None,
        "partner": public_user(partner) if partner else None,
        "points": sum(
            e.points for e in db.query(models.PointsEvent).filter(
                models.PointsEvent.user_id == user.id
            ).all()
        ),
    }


class PreferencesIn(BaseModel):
    theme: str | None = None
    daily_goal_minutes: int | None = None
    privacy: dict | None = None


class ProfileIn(BaseModel):
    name: str


@app.put("/api/me/profile")
def update_profile(
    body: ProfileIn,
    user: models.User = Depends(get_current_user),
    db: DbSession = Depends(get_db),
):
    # The name that comes from Google (or from the email prefix) is often
    # not the person's real name, so it must be changeable after sign-up.
    name = (body.name or "").strip()
    if not name or len(name) > 120:
        raise HTTPException(400, "Please enter a name between 1 and 120 characters")
    user.name = name
    db.commit()
    return {"ok": True, "user": public_user(user)}


@app.put("/api/me/preferences")
def update_preferences(
    body: PreferencesIn,
    user: models.User = Depends(get_current_user),
    db: DbSession = Depends(get_db),
):
    if body.theme in ("dark", "light"):
        user.theme = body.theme
    if body.daily_goal_minutes:
        user.daily_goal_minutes = max(5, min(1440, body.daily_goal_minutes))
    if body.privacy is not None:
        user.privacy = json.dumps(body.privacy)
    db.commit()
    return {"ok": True}


@app.get("/api/me/export")
def export_my_data(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    sessions = [session_out(s) for s in ended_sessions(db, user.id)]
    files = (
        db.query(models.VaultFile)
        .filter(models.VaultFile.owner_id == user.id)
        .all()
    )
    return {
        "user": public_user(user),
        "exported_at": iso(utcnow()),
        "couple_id": couple.id if couple else None,
        "sessions": sessions,
        "files": [
            {"id": f.id, "name": f.name, "scope": f.scope, "size": f.size,
             "created_at": iso(f.created_at)}
            for f in files
        ],
        "total_study_seconds": total_seconds_for(db, user.id),
    }


@app.delete("/api/me")
def delete_account(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    uid = user.id
    for model, field in [
        (models.StudySession, "user_id"), (models.Subject, "user_id"),
        (models.Goal, "user_id"), (models.Task, "user_id"),
        (models.Exam, "user_id"), (models.Notification, "user_id"),
        (models.PointsEvent, "user_id"), (models.UserAchievement, "user_id"),
        (models.CheckIn, "user_id"), (models.Commitment, "user_id"),
        (models.FlashcardDeck, "user_id"), (models.GeneratedQuiz, "user_id"),
    ]:
        db.query(model).filter(getattr(model, field) == uid).delete()
    file_ids = [f.id for f in db.query(models.VaultFile).filter(
        models.VaultFile.owner_id == uid).all()]
    if file_ids:
        db.query(models.DocumentChunk).filter(
            models.DocumentChunk.file_id.in_(file_ids)).delete(synchronize_session=False)
        db.query(models.FileShare).filter(
            models.FileShare.file_id.in_(file_ids)).delete(synchronize_session=False)
    db.query(models.VaultFile).filter(models.VaultFile.owner_id == uid).delete()
    db.query(models.VaultFolder).filter(models.VaultFolder.owner_id == uid).delete()
    db.query(models.FileShare).filter(models.FileShare.shared_with == uid).delete()
    db.query(models.Invitation).filter(models.Invitation.created_by == uid).delete()
    db.query(models.CoupleMember).filter(models.CoupleMember.user_id == uid).delete()
    db.query(models.ChatMessage).filter(models.ChatMessage.user_id == uid).delete()
    db.delete(user)
    db.commit()
    if partner:
        notify(db, partner.id, "Your partner deleted their account and was disconnected.")
    return {"ok": True}


# ---------------------------------------------------------- couples API

def _dissolve_couple(db: DbSession, couple: models.Couple) -> None:
    """Remove a couple workspace and everything that references it, in
    an order Postgres accepts — its foreign keys are enforced, unlike
    the local SQLite tests, so a bare `db.delete(couple)` fails live
    whenever an invitation, plant or note exists. NOT-NULL dependents
    are deleted, nullable references are detached, and shared vault
    items fall back to private under their owner so nothing they own
    becomes invisible."""
    cid = couple.id
    member_ids = [m.user_id for m in db.query(models.CoupleMember).filter(
        models.CoupleMember.couple_id == cid).all()]
    for model in (models.VaultFile, models.VaultFolder):
        db.query(model).filter(model.couple_id == cid).update(
            {"couple_id": None, "scope": "private"})
    for model in (models.StudySession, models.Goal, models.Task,
                  models.StudyRoom, models.CheckIn, models.Commitment,
                  models.UserAchievement, models.Challenge, models.PartnerQuiz):
        db.query(model).filter(model.couple_id == cid).update({"couple_id": None})
    db.query(models.MotivationNote).filter(
        models.MotivationNote.couple_id == cid).delete()
    db.query(models.PlantProgress).filter(
        models.PlantProgress.couple_id == cid).delete()
    db.query(models.Invitation).filter(
        models.Invitation.couple_id == cid).delete()
    if member_ids:
        db.query(models.FileShare).filter(
            (models.FileShare.shared_by.in_(member_ids))
            | (models.FileShare.shared_with.in_(member_ids))
        ).delete(synchronize_session=False)
    db.query(models.CoupleMember).filter(
        models.CoupleMember.couple_id == cid).delete()
    db.delete(couple)
    db.commit()


def _invite_code() -> str:
    alphabet = string.ascii_uppercase + string.digits
    return "DUO-" + "".join(secrets.choice(alphabet) for _ in range(6))


@app.post("/api/invitations")
def create_invitation(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if partner:
        raise HTTPException(400, "You are already connected to a partner")
    if not couple:
        couple = models.Couple()
        db.add(couple)
        db.commit()
        db.refresh(couple)
        db.add(models.CoupleMember(couple_id=couple.id, user_id=user.id))
        db.commit()
    # Revoke any previous unused invitation from this user.
    db.query(models.Invitation).filter(
        models.Invitation.created_by == user.id,
        models.Invitation.used_by.is_(None),
    ).update({"revoked": True})
    db.commit()
    inv = models.Invitation(
        couple_id=couple.id,
        code=_invite_code(),
        created_by=user.id,
        expires_at=utcnow() + timedelta(days=7),
    )
    db.add(inv)
    db.commit()
    return {"code": inv.code, "expires_at": iso(inv.expires_at), "couple_id": couple.id}


class AcceptIn(BaseModel):
    code: str


@app.post("/api/invitations/accept")
def accept_invitation(body: AcceptIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if couple and partner:
        raise HTTPException(400, "You are already in a couple workspace")
    inv = db.query(models.Invitation).filter(
        models.Invitation.code == body.code.strip().upper()
    ).first()
    if not inv or inv.revoked or inv.used_by is not None:
        raise HTTPException(404, "Invitation not found, already used, or revoked")
    if inv.expires_at < utcnow():
        raise HTTPException(410, "Invitation has expired")
    if inv.created_by == user.id:
        raise HTTPException(400, "You cannot accept your own invitation")
    members = db.query(models.CoupleMember).filter(
        models.CoupleMember.couple_id == inv.couple_id
    ).count()
    if members >= 2:
        raise HTTPException(400, "This workspace already has two members")
    if couple:
        # The user has a pending workspace of their own — they generated
        # a code earlier but nobody joined it. It has no partner and
        # nothing shared, so dissolve it and let them join this one.
        # (The old code dead-ended here with "disconnect it first", and
        # disconnect itself could fail on Postgres — see _dissolve_couple.)
        _dissolve_couple(db, couple)
    db.add(models.CoupleMember(couple_id=inv.couple_id, user_id=user.id))
    inv.used_by = user.id
    db.commit()
    creator = db.get(models.User, inv.created_by)
    notify(db, inv.created_by, f"{user.name} accepted your invitation — you are now connected on Duora.")
    notify(db, user.id, f"You are now connected with {creator.name if creator else 'your partner'} on Duora.")
    return {"ok": True, "couple_id": inv.couple_id, "partner": public_user(creator) if creator else None}


@app.post("/api/invitations/revoke")
def revoke_invitation(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    db.query(models.Invitation).filter(
        models.Invitation.created_by == user.id,
        models.Invitation.used_by.is_(None),
    ).update({"revoked": True})
    db.commit()
    return {"ok": True}


@app.post("/api/couples/disconnect")
def disconnect(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if not couple:
        raise HTTPException(400, "You are not in a couple workspace")
    _dissolve_couple(db, couple)
    if partner:
        notify(db, partner.id, "Your partner disconnected. Your private data was not shared or transferred.")
    return {"ok": True}


# ---------------------------------------------------------- subjects API

class SubjectIn(BaseModel):
    name: str
    color: str | None = None


@app.get("/api/subjects")
def list_subjects(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    subjects = db.query(models.Subject).filter(models.Subject.user_id == user.id).all()
    out = []
    for s in subjects:
        sessions = [
            x for x in ended_sessions(db, user.id) if x.subject_id == s.id
        ]
        out.append({
            "id": s.id, "name": s.name, "color": s.color,
            "total_seconds": sum(session_seconds(x) for x in sessions),
            "session_count": len(sessions),
        })
    return out


@app.post("/api/subjects")
def create_subject(body: SubjectIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    if not body.name.strip():
        raise HTTPException(400, "Subject name is required")
    s = models.Subject(user_id=user.id, name=body.name.strip(), color=body.color or "#A78BFA")
    db.add(s)
    db.commit()
    db.refresh(s)
    return {"id": s.id, "name": s.name, "color": s.color}


@app.delete("/api/subjects/{subject_id}")
def delete_subject(subject_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = db.get(models.Subject, subject_id)
    if not s or s.user_id != user.id:
        raise HTTPException(404, "Subject not found")
    db.delete(s)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------- sessions API

def session_out(s: models.StudySession) -> dict:
    return {
        "id": s.id,
        "subject_id": s.subject_id,
        "subject_name": s.subject_name,
        "topic": s.topic,
        "session_type": s.session_type,
        "goal": s.goal,
        "description": s.description,
        "status": s.status,
        "started_at": iso(s.started_at),
        "ended_at": iso(s.ended_at),
        "pause_started_at": iso(s.pause_started_at),
        "paused_seconds": float(s.paused_seconds or 0.0),
        "duration_seconds": round(session_seconds(s), 1),
        "room_id": s.room_id,
    }


class SessionStartIn(BaseModel):
    subject_id: int | None = None
    subject_name: str | None = None
    topic: str | None = None
    session_type: str | None = None
    goal: str | None = None
    description: str | None = None
    room_id: int | None = None
    pomodoro_preset: str | None = None  # "25/5" | "50/10" | "90/15"


@app.post("/api/sessions/start")
def start_session(body: SessionStartIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    existing = (
        db.query(models.StudySession)
        .filter(
            models.StudySession.user_id == user.id,
            models.StudySession.status.in_(["active", "paused"]),
        )
        .first()
    )
    if existing:
        raise HTTPException(409, "You already have an active session — end or discard it first")
    subject_name = body.subject_name or ""
    if body.subject_id:
        subj = db.get(models.Subject, body.subject_id)
        if not subj or subj.user_id != user.id:
            raise HTTPException(404, "Subject not found")
        subject_name = subj.name
    couple, _ = couple_of(db, user)
    stype = body.session_type or "Individual Study"
    if stype not in SESSION_TYPES:
        stype = "Individual Study"
    if body.pomodoro_preset in POMODORO_PRESETS:
        stype = "Pomodoro"
    s = models.StudySession(
        user_id=user.id,
        couple_id=couple.id if couple else None,
        subject_id=body.subject_id,
        subject_name=subject_name,
        topic=body.topic or "",
        session_type=stype,
        goal=body.goal or "",
        description=body.description or "",
        room_id=body.room_id,
        status="active",
        started_at=utcnow(),
    )
    db.add(s)
    db.commit()
    db.refresh(s)
    return session_out(s)


@app.get("/api/sessions/active")
def active_session(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = (
        db.query(models.StudySession)
        .filter(
            models.StudySession.user_id == user.id,
            models.StudySession.status.in_(["active", "paused"]),
        )
        .first()
    )
    return session_out(s) if s else None


def _own_session(db: DbSession, user: models.User, session_id: int) -> models.StudySession:
    s = db.get(models.StudySession, session_id)
    if not s or s.user_id != user.id:
        raise HTTPException(404, "Session not found")
    return s


@app.post("/api/sessions/{session_id}/pause")
def pause_session(session_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = _own_session(db, user, session_id)
    if s.status != "active":
        raise HTTPException(400, "Only an active session can be paused")
    s.status = "paused"
    s.pause_started_at = utcnow()
    db.commit()
    return session_out(s)


@app.post("/api/sessions/{session_id}/resume")
def resume_session(session_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = _own_session(db, user, session_id)
    if s.status != "paused":
        raise HTTPException(400, "Only a paused session can be resumed")
    s.paused_seconds = float(s.paused_seconds or 0) + (utcnow() - s.pause_started_at).total_seconds()
    s.pause_started_at = None
    s.status = "active"
    db.commit()
    return session_out(s)


@app.post("/api/sessions/{session_id}/end")
def end_session(session_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = _own_session(db, user, session_id)
    if s.status not in ("active", "paused"):
        raise HTTPException(400, "Session is not running")
    s.ended_at = utcnow()
    s.status = "ended"
    db.commit()
    db.refresh(s)
    out = session_out(s)
    couple, partner = couple_of(db, user)
    db.add(models.PointsEvent(user_id=user.id, points=10, reason="Completed a study session"))
    db.commit()
    grow_plant(db, couple.id if couple else None, energy=1)
    check_achievements(db, user)
    if partner and s.room_id:
        notify(db, partner.id, f"{user.name} finished a Study Date session.")
    return out


@app.post("/api/sessions/{session_id}/discard")
def discard_session(session_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    s = _own_session(db, user, session_id)
    s.status = "discarded"
    s.ended_at = utcnow()
    db.commit()
    return {"ok": True}


class ManualSessionIn(BaseModel):
    subject_name: str | None = None
    topic: str | None = None
    session_type: str | None = None
    minutes: float
    date: str | None = None  # ISO date, defaults to today


@app.post("/api/sessions/manual")
def manual_session(body: ManualSessionIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    if body.minutes <= 0 or body.minutes > 24 * 60:
        raise HTTPException(400, "Minutes must be between 0 and 1440")
    day = utcnow()
    if body.date:
        try:
            day = datetime.fromisoformat(body.date)
        except Exception:
            raise HTTPException(400, "Invalid date")
    couple, _ = couple_of(db, user)
    s = models.StudySession(
        user_id=user.id,
        couple_id=couple.id if couple else None,
        subject_name=body.subject_name or "",
        topic=body.topic or "",
        session_type=body.session_type or "Individual Study",
        status="ended",
        started_at=day,
        ended_at=day + timedelta(minutes=body.minutes),
        manual_seconds=body.minutes * 60,
    )
    db.add(s)
    db.commit()
    db.refresh(s)
    check_achievements(db, user)
    return session_out(s)


@app.get("/api/sessions")
def list_sessions(
    subject: str | None = None,
    session_type: str | None = None,
    user: models.User = Depends(get_current_user),
    db: DbSession = Depends(get_db),
):
    rows = ended_sessions(db, user.id)
    rows.sort(key=lambda s: s.started_at, reverse=True)
    out = [session_out(s) for s in rows]
    if subject:
        out = [o for o in out if o["subject_name"] == subject]
    if session_type:
        out = [o for o in out if o["session_type"] == session_type]
    return out


# --------------------------------------------------------- dashboard API

def _period_seconds(db: DbSession, user_id: int, start: datetime, end: datetime) -> float:
    return sum(
        session_seconds(s)
        for s in ended_sessions(db, user_id)
        if start <= s.started_at < end
    )


def user_summary(db: DbSession, user_id: int) -> dict:
    now = utcnow()
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = today_start - timedelta(days=now.weekday())
    month_start = today_start.replace(day=1)
    far = today_start + timedelta(days=1)
    sessions = ended_sessions(db, user_id)
    by_subject: dict[str, float] = {}
    for s in sessions:
        key = s.subject_name or "Unspecified"
        by_subject[key] = by_subject.get(key, 0.0) + session_seconds(s)
    return {
        "today_seconds": _period_seconds(db, user_id, today_start, far),
        "week_seconds": _period_seconds(db, user_id, week_start, far),
        "month_seconds": _period_seconds(db, user_id, month_start, far),
        "total_seconds": sum(session_seconds(s) for s in sessions),
        "session_count": len(sessions),
        "streak_days": current_streak(db, user_id),
        "by_subject": {k: round(v, 1) for k, v in by_subject.items()},
        "recent_sessions": [
            session_out(s) for s in sorted(sessions, key=lambda x: x.started_at, reverse=True)[:5]
        ],
    }


@app.get("/api/dashboard")
def dashboard(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    mine = user_summary(db, user.id)
    partner_summary = None
    combined = None
    if partner:
        partner_summary = user_summary(db, partner.id)
        combined = {
            "today_seconds": mine["today_seconds"] + partner_summary["today_seconds"],
            "week_seconds": mine["week_seconds"] + partner_summary["week_seconds"],
            "total_seconds": mine["total_seconds"] + partner_summary["total_seconds"],
            "session_count": mine["session_count"] + partner_summary["session_count"],
        }
        # Respect the partner's privacy toggles for detail fields.
        try:
            privacy = json.loads(partner.privacy or "{}")
        except Exception:
            privacy = {}
        if not privacy.get("share_subject", True):
            partner_summary["by_subject"] = {}
            partner_summary["recent_sessions"] = []
    upcoming_exams = (
        db.query(models.Exam)
        .filter(models.Exam.user_id == user.id, models.Exam.exam_date >= utcnow())
        .order_by(models.Exam.exam_date)
        .limit(5)
        .all()
    )
    open_tasks = (
        db.query(models.Task)
        .filter(models.Task.user_id == user.id, models.Task.done.is_(False))
        .order_by(models.Task.deadline)
        .limit(5)
        .all()
    )
    return {
        "mine": mine,
        "partner": ({"user": public_user(partner), **partner_summary} if partner_summary else None),
        "combined": combined,
        "daily_goal_minutes": user.daily_goal_minutes,
        "upcoming_exams": [
            {"id": e.id, "name": e.name, "exam_date": iso(e.exam_date),
             "days_left": max(0, (e.exam_date.date() - utcnow().date()).days),
             "syllabus_percent": e.syllabus_percent}
            for e in upcoming_exams
        ],
        "upcoming_tasks": [
            {"id": t.id, "title": t.title, "deadline": iso(t.deadline),
             "priority": t.priority, "shared": t.shared}
            for t in open_tasks
        ],
    }


@app.get("/api/calendar")
def calendar_data(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    """Per-day totals for the last 182 days — drives the heatmap and the
    monthly calendar."""
    per_day: dict[str, float] = {}
    for s in ended_sessions(db, user.id):
        key = s.started_at.date().isoformat()
        per_day[key] = per_day.get(key, 0.0) + session_seconds(s)
    cutoff = (utcnow() - timedelta(days=182)).date().isoformat()
    return {
        "days": {k: round(v, 1) for k, v in per_day.items() if k >= cutoff},
        "streak_days": current_streak(db, user.id),
    }


# ------------------------------------------------------------- vault API

def file_out(f: models.VaultFile, shared_by: str | None = None) -> dict:
    return {
        "id": f.id,
        "name": f.name,
        "mime": f.mime,
        "size": f.size,
        "scope": f.scope,
        "folder_id": f.folder_id,
        "tags": f.tags,
        "favourite": f.favourite,
        "owner_id": f.owner_id,
        "has_text": bool(f.text_content),
        "shared_by": shared_by,
        "created_at": iso(f.created_at),
    }


def can_access_file(db: DbSession, user: models.User, f: models.VaultFile) -> bool:
    if f.owner_id == user.id:
        return True
    couple, _ = couple_of(db, user)
    if f.scope == "shared" and couple and f.couple_id == couple.id:
        return True
    share = (
        db.query(models.FileShare)
        .filter(
            models.FileShare.file_id == f.id,
            models.FileShare.shared_with == user.id,
        )
        .first()
    )
    return share is not None


class FolderIn(BaseModel):
    name: str
    scope: str | None = None
    parent_id: int | None = None


@app.get("/api/vault/folders")
def list_folders(scope: str = "private", user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    q = db.query(models.VaultFolder).filter(models.VaultFolder.scope == scope)
    if scope == "private":
        q = q.filter(models.VaultFolder.owner_id == user.id)
    else:
        if not couple:
            return []
        q = q.filter(models.VaultFolder.couple_id == couple.id)
    return [{"id": f.id, "name": f.name, "parent_id": f.parent_id, "scope": f.scope} for f in q.all()]


@app.post("/api/vault/folders")
def create_folder(body: FolderIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    scope = body.scope or "private"
    couple, _ = couple_of(db, user)
    if scope == "shared" and not couple:
        raise HTTPException(400, "Connect with a partner to use the shared vault")
    folder = models.VaultFolder(
        owner_id=user.id,
        couple_id=couple.id if scope == "shared" and couple else None,
        scope=scope,
        name=body.name.strip(),
        parent_id=body.parent_id,
    )
    db.add(folder)
    db.commit()
    db.refresh(folder)
    return {"id": folder.id, "name": folder.name, "scope": folder.scope}


@app.delete("/api/vault/folders/{folder_id}")
def delete_folder(folder_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    folder = db.get(models.VaultFolder, folder_id)
    if not folder:
        raise HTTPException(404, "Folder not found")
    couple, _ = couple_of(db, user)
    allowed = folder.owner_id == user.id or (
        folder.scope == "shared" and couple and folder.couple_id == couple.id
    )
    if not allowed:
        raise HTTPException(403, "Not your folder")
    db.query(models.VaultFile).filter(models.VaultFile.folder_id == folder_id).update(
        {"folder_id": None}
    )
    db.delete(folder)
    db.commit()
    return {"ok": True}


@app.post("/api/vault/upload")
async def upload_file(
    file: UploadFile = File(...),
    scope: str = Form("private"),
    folder_id: int | None = Form(None),
    tags: str = Form(""),
    user: models.User = Depends(get_current_user),
    db: DbSession = Depends(get_db),
):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in ai_mod.ALLOWED_UPLOAD_EXTS:
        raise HTTPException(400, f"File type {ext or '(none)'} is not supported")
    data = await file.read()
    if len(data) > settings.MAX_UPLOAD_BYTES:
        raise HTTPException(413, "File is too large (15 MB limit)")
    couple, _ = couple_of(db, user)
    if scope == "shared" and not couple:
        raise HTTPException(400, "Connect with a partner to use the shared vault")
    text = ai_mod.extract_text(file.filename, data)
    vf = models.VaultFile(
        owner_id=user.id,
        couple_id=couple.id if scope == "shared" and couple else None,
        scope=scope,
        folder_id=folder_id,
        name=file.filename,
        mime=file.content_type or "application/octet-stream",
        size=len(data),
        data=data,
        tags=tags,
        text_content=text,
    )
    db.add(vf)
    db.commit()
    db.refresh(vf)
    chunks = ai_mod.rebuild_chunks(db, vf)
    return {**file_out(vf), "chunks": chunks, "text_extracted": bool(text)}


@app.get("/api/vault/files")
def list_files(scope: str = "private", search: str | None = None,
               user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    if scope == "private":
        rows = db.query(models.VaultFile).filter(
            models.VaultFile.owner_id == user.id, models.VaultFile.scope == "private"
        ).all()
        out = [file_out(f) for f in rows]
    elif scope == "shared":
        if not couple:
            return []
        rows = db.query(models.VaultFile).filter(
            models.VaultFile.scope == "shared", models.VaultFile.couple_id == couple.id
        ).all()
        out = [file_out(f) for f in rows]
    elif scope == "shared_with_me":
        shares = db.query(models.FileShare).filter(
            models.FileShare.shared_with == user.id
        ).all()
        out = []
        for share in shares:
            f = db.get(models.VaultFile, share.file_id)
            if f:
                sharer = db.get(models.User, share.shared_by)
                out.append(file_out(f, shared_by=sharer.name if sharer else None))
    else:
        raise HTTPException(400, "Unknown scope")
    if search:
        out = [o for o in out if search.lower() in o["name"].lower()]
    out.sort(key=lambda o: o["created_at"] or "", reverse=True)
    return out


@app.get("/api/vault/files/{file_id}/download")
def download_file(file_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f or not can_access_file(db, user, f):
        raise HTTPException(404, "File not found")
    return Response(
        content=f.data,
        media_type=f.mime,
        headers={"Content-Disposition": f'attachment; filename="{f.name}"'},
    )


@app.get("/api/vault/files/{file_id}/text")
def file_text(file_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f or not can_access_file(db, user, f):
        raise HTTPException(404, "File not found")
    return {"id": f.id, "name": f.name, "text": f.text_content or ""}


class FilePatchIn(BaseModel):
    name: str | None = None
    tags: str | None = None
    favourite: bool | None = None
    folder_id: int | None = None


@app.patch("/api/vault/files/{file_id}")
def patch_file(file_id: int, body: FilePatchIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f or not can_access_file(db, user, f):
        raise HTTPException(404, "File not found")
    if f.owner_id != user.id and f.scope != "shared":
        raise HTTPException(403, "Only the owner can modify this file")
    if body.name:
        f.name = body.name.strip()
    if body.tags is not None:
        f.tags = body.tags
    if body.favourite is not None:
        f.favourite = body.favourite
    if body.folder_id is not None:
        f.folder_id = body.folder_id or None
    db.commit()
    return file_out(f)


@app.delete("/api/vault/files/{file_id}")
def delete_file(file_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f:
        raise HTTPException(404, "File not found")
    couple, _ = couple_of(db, user)
    allowed = f.owner_id == user.id or (
        f.scope == "shared" and couple and f.couple_id == couple.id
    )
    if not allowed:
        raise HTTPException(403, "Not your file")
    db.query(models.DocumentChunk).filter(models.DocumentChunk.file_id == f.id).delete()
    db.query(models.FileShare).filter(models.FileShare.file_id == f.id).delete()
    db.delete(f)
    db.commit()
    return {"ok": True}


@app.post("/api/vault/files/{file_id}/share")
def share_file(file_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f or f.owner_id != user.id:
        raise HTTPException(404, "File not found")
    couple, partner = couple_of(db, user)
    if not partner:
        raise HTTPException(400, "Connect with a partner before sharing")
    existing = db.query(models.FileShare).filter(
        models.FileShare.file_id == f.id, models.FileShare.shared_with == partner.id
    ).first()
    if not existing:
        db.add(models.FileShare(file_id=f.id, shared_by=user.id, shared_with=partner.id))
        db.commit()
        notify(db, partner.id, f"{user.name} shared '{f.name}' with you.")
    return {"ok": True, "shared_with": partner.id}


@app.delete("/api/vault/files/{file_id}/share")
def revoke_share(file_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    f = db.get(models.VaultFile, file_id)
    if not f or f.owner_id != user.id:
        raise HTTPException(404, "File not found")
    db.query(models.FileShare).filter(models.FileShare.file_id == f.id).delete()
    db.commit()
    return {"ok": True}


# -------------------------------------------------------- study date API

class RoomIn(BaseModel):
    name: str | None = None
    subject_name: str | None = None
    message: str | None = None
    scheduled_at: str | None = None
    expected_minutes: int | None = None


def room_out(r: models.StudyRoom) -> dict:
    return {
        "id": r.id, "name": r.name, "room_name": r.room_name,
        "subject_name": r.subject_name, "message": r.message,
        "scheduled_at": iso(r.scheduled_at), "expected_minutes": r.expected_minutes,
        "status": r.status, "silent_mode": r.silent_mode,
        "created_by": r.created_by, "created_at": iso(r.created_at),
    }


def _own_room(db: DbSession, user: models.User, room_id: int) -> models.StudyRoom:
    r = db.get(models.StudyRoom, room_id)
    if not r:
        raise HTTPException(404, "Room not found")
    couple, _ = couple_of(db, user)
    allowed = r.created_by == user.id or (couple and r.couple_id == couple.id)
    if not allowed:
        raise HTTPException(403, "Only your couple can access this room")
    return r


@app.post("/api/rooms")
def create_room(body: RoomIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    scheduled = None
    if body.scheduled_at:
        try:
            scheduled = datetime.fromisoformat(body.scheduled_at.replace("Z", ""))
        except Exception:
            raise HTTPException(400, "Invalid scheduled_at")
    # room_name is unique per couple + timestamp — never guessable from ids alone.
    suffix = secrets.token_hex(4)
    room_name = f"duora-{(couple.id if couple else 'solo')}-{suffix}"
    r = models.StudyRoom(
        couple_id=couple.id if couple else None,
        created_by=user.id,
        name=body.name or "Study Date",
        room_name=room_name,
        subject_name=body.subject_name or "",
        message=body.message or "",
        scheduled_at=scheduled,
        expected_minutes=body.expected_minutes or 50,
    )
    db.add(r)
    db.commit()
    db.refresh(r)
    if partner:
        notify(db, partner.id, f"{user.name} invited you to a Study Date: {r.name}")
        check_achievements(db, user)
    return room_out(r)


@app.get("/api/rooms")
def list_rooms(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    q = db.query(models.StudyRoom)
    if couple:
        q = q.filter(
            (models.StudyRoom.couple_id == couple.id)
            | (models.StudyRoom.created_by == user.id)
        )
    else:
        q = q.filter(models.StudyRoom.created_by == user.id)
    rows = q.order_by(models.StudyRoom.created_at.desc()).all()
    return [room_out(r) for r in rows]


@app.get("/api/rooms/{room_id}")
def get_room(room_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    return room_out(_own_room(db, user, room_id))


@app.post("/api/rooms/{room_id}/token")
def room_token(room_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    r = _own_room(db, user, room_id)
    if not livekit_configured():
        return {
            "configured": False,
            "message": "Video is pending — LiveKit credentials are not configured on the server. Chat, shared Pomodoro, notes and whiteboard still work.",
        }
    token = mint_room_token(r.room_name, f"user-{user.id}", user.name)
    return {"configured": True, "ws_url": settings.LIVEKIT_URL, "token": token, "room_name": r.room_name}


class RoomPatchIn(BaseModel):
    status: str | None = None
    silent_mode: bool | None = None
    notes: str | None = None
    whiteboard: str | None = None


@app.patch("/api/rooms/{room_id}")
def patch_room(room_id: int, body: RoomPatchIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    r = _own_room(db, user, room_id)
    if body.status in ("open", "closed"):
        r.status = body.status
    if body.silent_mode is not None:
        r.silent_mode = body.silent_mode
    if body.notes is not None:
        r.notes = body.notes
    if body.whiteboard is not None:
        r.whiteboard = body.whiteboard
    db.commit()
    return {**room_out(r), "notes": r.notes, "whiteboard": r.whiteboard}


@app.get("/api/rooms/{room_id}/workspace")
def room_workspace(room_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    r = _own_room(db, user, room_id)
    return {"notes": r.notes or "", "whiteboard": r.whiteboard or ""}


class ChatIn(BaseModel):
    text: str
    kind: str | None = None


@app.get("/api/rooms/{room_id}/chat")
def list_chat(room_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    r = _own_room(db, user, room_id)
    rows = (
        db.query(models.ChatMessage)
        .filter(models.ChatMessage.room_id == r.id)
        .order_by(models.ChatMessage.created_at)
        .all()
    )
    names = {u.id: u.name for u in db.query(models.User).all()}
    return [
        {"id": m.id, "user_id": m.user_id, "author": names.get(m.user_id, ""),
         "kind": m.kind, "text": m.text, "created_at": iso(m.created_at)}
        for m in rows
    ]


@app.post("/api/rooms/{room_id}/chat")
def post_chat(room_id: int, body: ChatIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    r = _own_room(db, user, room_id)
    if not body.text.strip():
        raise HTTPException(400, "Message is empty")
    m = models.ChatMessage(
        room_id=r.id, user_id=user.id,
        kind=body.kind if body.kind in ("text", "reaction") else "text",
        text=body.text.strip()[:2000],
    )
    db.add(m)
    db.commit()
    db.refresh(m)
    return {"id": m.id, "created_at": iso(m.created_at)}


# ------------------------------------------------------------- goals API

class GoalIn(BaseModel):
    title: str
    target_minutes: int
    period: str | None = None
    scope: str | None = None
    subject_name: str | None = None


def goal_progress(db: DbSession, goal: models.Goal, user: models.User) -> dict:
    now = utcnow()
    if goal.period == "daily":
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    elif goal.period == "monthly":
        start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    else:
        start = now.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=now.weekday())
    end = now + timedelta(days=1)
    if goal.scope == "couple" and goal.couple_id:
        member_ids = [
            m.user_id for m in db.query(models.CoupleMember).filter(
                models.CoupleMember.couple_id == goal.couple_id
            ).all()
        ]
        contributions = {}
        total = 0.0
        for mid in member_ids:
            secs = _period_seconds(db, mid, start, end)
            if goal.subject_name:
                secs = sum(
                    session_seconds(s) for s in ended_sessions(db, mid)
                    if start <= s.started_at < end and s.subject_name == goal.subject_name
                )
            contributions[mid] = round(secs / 60, 1)
            total += secs
        minutes = total / 60
    else:
        secs = _period_seconds(db, goal.user_id, start, end)
        if goal.subject_name:
            secs = sum(
                session_seconds(s) for s in ended_sessions(db, goal.user_id)
                if start <= s.started_at < end and s.subject_name == goal.subject_name
            )
        minutes = secs / 60
        contributions = {goal.user_id: round(minutes, 1)}
    pct = min(100.0, round(100 * minutes / goal.target_minutes, 1)) if goal.target_minutes else 0.0
    return {"minutes_done": round(minutes, 1), "percent": pct, "contributions": contributions}


@app.get("/api/goals")
def list_goals(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    rows = db.query(models.Goal).filter(models.Goal.user_id == user.id).all()
    if couple:
        rows += db.query(models.Goal).filter(
            models.Goal.couple_id == couple.id, models.Goal.scope == "couple"
        ).all()
    return [
        {"id": g.id, "title": g.title, "scope": g.scope, "period": g.period,
         "target_minutes": g.target_minutes, "subject_name": g.subject_name,
         **goal_progress(db, g, user)}
        for g in rows
    ]


@app.post("/api/goals")
def create_goal(body: GoalIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    scope = body.scope or "individual"
    if scope == "couple" and not couple:
        raise HTTPException(400, "Connect with a partner to create a shared goal")
    g = models.Goal(
        scope=scope,
        user_id=user.id if scope == "individual" else None,
        couple_id=couple.id if scope == "couple" else None,
        title=body.title.strip(),
        target_minutes=max(1, body.target_minutes),
        period=body.period or "weekly",
        subject_name=body.subject_name or "",
    )
    db.add(g)
    db.commit()
    db.refresh(g)
    if scope == "couple":
        check_achievements(db, user)
    return {"id": g.id, "title": g.title, "scope": g.scope}


@app.delete("/api/goals/{goal_id}")
def delete_goal(goal_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    g = db.get(models.Goal, goal_id)
    if not g:
        raise HTTPException(404, "Goal not found")
    couple, _ = couple_of(db, user)
    allowed = g.user_id == user.id or (couple and g.couple_id == couple.id)
    if not allowed:
        raise HTTPException(403, "Not your goal")
    db.delete(g)
    db.commit()
    return {"ok": True}


# ------------------------------------------------------ tasks & exams API

class TaskIn(BaseModel):
    title: str
    description: str | None = None
    subject_name: str | None = None
    priority: str | None = None
    deadline: str | None = None
    estimated_minutes: int | None = None
    shared: bool | None = None


def task_out(t: models.Task) -> dict:
    return {
        "id": t.id, "title": t.title, "description": t.description,
        "subject_name": t.subject_name, "priority": t.priority,
        "deadline": iso(t.deadline), "estimated_minutes": t.estimated_minutes,
        "done": t.done, "shared": t.shared, "user_id": t.user_id,
    }


@app.get("/api/tasks")
def list_tasks(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    rows = db.query(models.Task).filter(models.Task.user_id == user.id).all()
    if couple:
        rows += db.query(models.Task).filter(
            models.Task.couple_id == couple.id, models.Task.shared.is_(True),
            models.Task.user_id != user.id,
        ).all()
    return [task_out(t) for t in sorted(rows, key=lambda x: x.created_at)]


@app.post("/api/tasks")
def create_task(body: TaskIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    deadline = None
    if body.deadline:
        try:
            deadline = datetime.fromisoformat(body.deadline.replace("Z", ""))
        except Exception:
            raise HTTPException(400, "Invalid deadline")
    t = models.Task(
        user_id=user.id,
        couple_id=couple.id if (body.shared and couple) else None,
        shared=bool(body.shared and couple),
        title=body.title.strip(),
        description=body.description or "",
        subject_name=body.subject_name or "",
        priority=body.priority or "medium",
        deadline=deadline,
        estimated_minutes=body.estimated_minutes or 30,
    )
    db.add(t)
    db.commit()
    db.refresh(t)
    return task_out(t)


@app.patch("/api/tasks/{task_id}")
def patch_task(task_id: int, body: dict, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    t = db.get(models.Task, task_id)
    if not t:
        raise HTTPException(404, "Task not found")
    couple, _ = couple_of(db, user)
    allowed = t.user_id == user.id or (t.shared and couple and t.couple_id == couple.id)
    if not allowed:
        raise HTTPException(403, "Not your task")
    if "done" in body:
        t.done = bool(body["done"])
        if t.done:
            db.add(models.PointsEvent(user_id=user.id, points=5, reason="Completed a task"))
    if "title" in body:
        t.title = str(body["title"])[:200]
    db.commit()
    return task_out(t)


@app.delete("/api/tasks/{task_id}")
def delete_task(task_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    t = db.get(models.Task, task_id)
    if not t or t.user_id != user.id:
        raise HTTPException(404, "Task not found")
    db.delete(t)
    db.commit()
    return {"ok": True}


class ExamIn(BaseModel):
    name: str
    exam_date: str
    syllabus_percent: int | None = None


@app.get("/api/exams")
def list_exams(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    rows = db.query(models.Exam).filter(models.Exam.user_id == user.id).order_by(models.Exam.exam_date).all()
    return [
        {"id": e.id, "name": e.name, "exam_date": iso(e.exam_date),
         "days_left": max(0, (e.exam_date.date() - utcnow().date()).days),
         "syllabus_percent": e.syllabus_percent}
        for e in rows
    ]


@app.post("/api/exams")
def create_exam(body: ExamIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    try:
        when = datetime.fromisoformat(body.exam_date.replace("Z", ""))
    except Exception:
        raise HTTPException(400, "Invalid exam_date")
    e = models.Exam(
        user_id=user.id, name=body.name.strip(), exam_date=when,
        syllabus_percent=max(0, min(100, body.syllabus_percent or 0)),
    )
    db.add(e)
    db.commit()
    db.refresh(e)
    return {"id": e.id, "name": e.name}


@app.patch("/api/exams/{exam_id}")
def patch_exam(exam_id: int, body: dict, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    e = db.get(models.Exam, exam_id)
    if not e or e.user_id != user.id:
        raise HTTPException(404, "Exam not found")
    if "syllabus_percent" in body:
        e.syllabus_percent = max(0, min(100, int(body["syllabus_percent"])))
    db.commit()
    return {"ok": True}


@app.delete("/api/exams/{exam_id}")
def delete_exam(exam_id: int, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    e = db.get(models.Exam, exam_id)
    if not e or e.user_id != user.id:
        raise HTTPException(404, "Exam not found")
    db.delete(e)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------- gamification API

@app.get("/api/achievements")
def achievements(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    check_achievements(db, user)
    mine = {
        a.achievement_key: iso(a.awarded_at)
        for a in db.query(models.UserAchievement).filter(
            models.UserAchievement.user_id == user.id
        ).all()
    }
    couple, partner = couple_of(db, user)
    partner_keys = []
    if partner:
        partner_keys = [
            a.achievement_key for a in db.query(models.UserAchievement).filter(
                models.UserAchievement.user_id == partner.id
            ).all()
        ]
    return {
        "catalogue": [
            {"key": k, "label": v, "unlocked_at": mine.get(k), "unlocked": k in mine}
            for k, v in ACHIEVEMENTS
        ],
        "partner_unlocked": partner_keys,
        "points": sum(
            e.points for e in db.query(models.PointsEvent).filter(
                models.PointsEvent.user_id == user.id
            ).all()
        ),
    }


@app.get("/api/plant")
def plant(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    if not couple:
        return {"connected": False, "energy": 0, "stage": "Seed (connect with a partner to start your plant)"}
    p = db.query(models.PlantProgress).filter(
        models.PlantProgress.couple_id == couple.id
    ).first()
    energy = p.energy if p else 0
    stages = [(0, "Seed"), (5, "Sprout"), (15, "Seedling"), (30, "Young plant"),
              (60, "Blooming"), (100, "Flourishing"), (200, "Garden")]
    stage = stages[0][1]
    for threshold, label in stages:
        if energy >= threshold:
            stage = label
    return {"connected": True, "energy": energy, "stage": stage}


class MotivationIn(BaseModel):
    text: str
    pinned: bool | None = None
    scheduled_at: str | None = None


@app.get("/api/motivation")
def list_motivation(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    if not couple:
        return []
    rows = db.query(models.MotivationNote).filter(
        models.MotivationNote.couple_id == couple.id
    ).order_by(models.MotivationNote.created_at.desc()).all()
    names = {u.id: u.name for u in db.query(models.User).all()}
    now = utcnow()
    return [
        {"id": n.id, "text": n.text, "pinned": n.pinned,
         "from_user": n.from_user, "from_name": names.get(n.from_user, ""),
         "to_user": n.to_user, "mine": n.from_user == user.id,
         "visible": (n.scheduled_at is None or n.scheduled_at <= now or n.from_user == user.id),
         "scheduled_at": iso(n.scheduled_at), "created_at": iso(n.created_at)}
        for n in rows
        if n.scheduled_at is None or n.scheduled_at <= now or n.from_user == user.id
    ]


@app.post("/api/motivation")
def send_motivation(body: MotivationIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if not partner:
        raise HTTPException(400, "Connect with a partner first")
    scheduled = None
    if body.scheduled_at:
        try:
            scheduled = datetime.fromisoformat(body.scheduled_at.replace("Z", ""))
        except Exception:
            raise HTTPException(400, "Invalid scheduled_at")
    n = models.MotivationNote(
        couple_id=couple.id, from_user=user.id, to_user=partner.id,
        text=body.text.strip()[:1000], pinned=bool(body.pinned), scheduled_at=scheduled,
    )
    db.add(n)
    db.commit()
    if scheduled is None:
        notify(db, partner.id, f"{user.name} sent you a motivation note.")
    return {"ok": True, "id": n.id}


@app.patch("/api/motivation/{note_id}")
def patch_motivation(note_id: int, body: dict, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    n = db.get(models.MotivationNote, note_id)
    couple, _ = couple_of(db, user)
    if not n or not couple or n.couple_id != couple.id:
        raise HTTPException(404, "Note not found")
    if "pinned" in body:
        n.pinned = bool(body["pinned"])
    db.commit()
    return {"ok": True}


class CheckInIn(BaseModel):
    plan: str | None = None
    mood: str | None = None
    priorities: str | None = None
    expected_minutes: int | None = None


@app.get("/api/checkins")
def list_checkins(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    ids = [user.id] + ([partner.id] if partner else [])
    rows = db.query(models.CheckIn).filter(
        models.CheckIn.user_id.in_(ids)
    ).order_by(models.CheckIn.created_at.desc()).limit(14).all()
    names = {u.id: u.name for u in db.query(models.User).all()}
    return [
        {"id": c.id, "user_id": c.user_id, "name": names.get(c.user_id, ""),
         "mine": c.user_id == user.id, "plan": c.plan, "mood": c.mood,
         "priorities": c.priorities, "expected_minutes": c.expected_minutes,
         "created_at": iso(c.created_at)}
        for c in rows
    ]


@app.post("/api/checkins")
def create_checkin(body: CheckInIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    c = models.CheckIn(
        user_id=user.id, couple_id=couple.id if couple else None,
        plan=body.plan or "", mood=body.mood or "",
        priorities=body.priorities or "", expected_minutes=body.expected_minutes or 0,
    )
    db.add(c)
    db.commit()
    return {"ok": True, "id": c.id}


class CommitmentIn(BaseModel):
    text: str
    deadline: str | None = None


@app.get("/api/commitments")
def list_commitments(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    ids = [user.id] + ([partner.id] if partner else [])
    rows = db.query(models.Commitment).filter(
        models.Commitment.user_id.in_(ids)
    ).order_by(models.Commitment.created_at.desc()).all()
    names = {u.id: u.name for u in db.query(models.User).all()}
    return [
        {"id": c.id, "user_id": c.user_id, "name": names.get(c.user_id, ""),
         "mine": c.user_id == user.id, "text": c.text, "done": c.done,
         "deadline": iso(c.deadline), "created_at": iso(c.created_at)}
        for c in rows
    ]


@app.post("/api/commitments")
def create_commitment(body: CommitmentIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    deadline = None
    if body.deadline:
        try:
            deadline = datetime.fromisoformat(body.deadline.replace("Z", ""))
        except Exception:
            raise HTTPException(400, "Invalid deadline")
    c = models.Commitment(
        user_id=user.id, couple_id=couple.id if couple else None,
        text=body.text.strip()[:1000], deadline=deadline,
    )
    db.add(c)
    db.commit()
    return {"ok": True, "id": c.id}


@app.patch("/api/commitments/{commitment_id}")
def patch_commitment(commitment_id: int, body: dict, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    c = db.get(models.Commitment, commitment_id)
    if not c or c.user_id != user.id:
        raise HTTPException(404, "Commitment not found")
    if "done" in body:
        c.done = bool(body["done"])
    db.commit()
    return {"ok": True}


class ChallengeIn(BaseModel):
    title: str
    target_minutes: int | None = None


@app.get("/api/challenges")
def list_challenges(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    if not couple:
        return []
    rows = db.query(models.Challenge).filter(models.Challenge.couple_id == couple.id).all()
    out = []
    week_start = utcnow().replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=utcnow().weekday())
    for ch in rows:
        member_ids = [m.user_id for m in db.query(models.CoupleMember).filter(
            models.CoupleMember.couple_id == couple.id).all()]
        minutes = sum(_period_seconds(db, mid, week_start, utcnow() + timedelta(days=1)) for mid in member_ids) / 60
        out.append({"id": ch.id, "title": ch.title, "target_minutes": ch.target_minutes,
                    "minutes_this_week": round(minutes, 1), "done": ch.done or minutes >= ch.target_minutes})
    return out


@app.post("/api/challenges")
def create_challenge(body: ChallengeIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if not couple:
        raise HTTPException(400, "Connect with a partner first")
    ch = models.Challenge(couple_id=couple.id, created_by=user.id,
                          title=body.title.strip(), target_minutes=body.target_minutes or 120)
    db.add(ch)
    db.commit()
    if partner:
        notify(db, partner.id, f"{user.name} started a challenge: {ch.title}")
    return {"ok": True, "id": ch.id}


class QuizIn(BaseModel):
    title: str
    questions: list  # [{question, type, options?, answer}]


@app.get("/api/quizzes")
def list_quizzes(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    rows = db.query(models.PartnerQuiz).filter(
        (models.PartnerQuiz.from_user == user.id) | (models.PartnerQuiz.to_user == user.id)
    ).order_by(models.PartnerQuiz.created_at.desc()).all()
    out = []
    for q in rows:
        try:
            questions = json.loads(q.questions or "[]")
        except Exception:
            questions = []
        mine_to_take = q.to_user == user.id
        out.append({
            "id": q.id, "title": q.title, "from_user": q.from_user, "to_user": q.to_user,
            "mine_to_take": mine_to_take, "taken": q.score is not None, "score": q.score,
            "total": len(questions),
            # Answers are only revealed to the creator, or after taking.
            "questions": [
                {k: v for k, v in qq.items() if k != "answer" or not mine_to_take or q.score is not None}
                for qq in questions
            ],
        })
    return out


@app.post("/api/quizzes")
def create_quiz(body: QuizIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    if not partner:
        raise HTTPException(400, "Connect with a partner first")
    if not body.questions:
        raise HTTPException(400, "Add at least one question")
    q = models.PartnerQuiz(
        couple_id=couple.id, from_user=user.id, to_user=partner.id,
        title=body.title.strip(), questions=json.dumps(body.questions),
    )
    db.add(q)
    db.commit()
    notify(db, partner.id, f"{user.name} created a quiz for you: {q.title}")
    return {"ok": True, "id": q.id}


@app.post("/api/quizzes/{quiz_id}/submit")
def submit_quiz(quiz_id: int, body: dict, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    q = db.get(models.PartnerQuiz, quiz_id)
    if not q or q.to_user != user.id:
        raise HTTPException(404, "Quiz not found")
    if q.score is not None:
        raise HTTPException(400, "You already took this quiz")
    questions = json.loads(q.questions or "[]")
    answers = body.get("answers", [])
    score = 0
    for i, qq in enumerate(questions):
        given = str(answers[i]).strip().lower() if i < len(answers) else ""
        if given and given == str(qq.get("answer", "")).strip().lower():
            score += 1
    q.answers = json.dumps(answers)
    q.score = score
    db.commit()
    creator = db.get(models.User, q.from_user)
    if creator:
        notify(db, creator.id, f"{user.name} scored {score}/{len(questions)} on your quiz '{q.title}'.")
    return {"ok": True, "score": score, "total": len(questions)}


@app.get("/api/notifications")
def list_notifications(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    rows = db.query(models.Notification).filter(
        models.Notification.user_id == user.id
    ).order_by(models.Notification.created_at.desc()).limit(50).all()
    return [{"id": n.id, "text": n.text, "read": n.read, "created_at": iso(n.created_at)} for n in rows]


@app.post("/api/notifications/read")
def mark_notifications_read(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    db.query(models.Notification).filter(
        models.Notification.user_id == user.id
    ).update({"read": True})
    db.commit()
    return {"ok": True}


@app.get("/api/journey")
def journey(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    events = []
    mine = db.query(models.UserAchievement).filter(
        models.UserAchievement.user_id == user.id
    ).all()
    for a in mine:
        events.append({"date": iso(a.awarded_at), "kind": "achievement",
                       "text": f"You unlocked: {dict(ACHIEVEMENTS).get(a.achievement_key, a.achievement_key)}"})
    if partner:
        theirs = db.query(models.UserAchievement).filter(
            models.UserAchievement.user_id == partner.id
        ).all()
        for a in theirs:
            events.append({"date": iso(a.awarded_at), "kind": "achievement",
                           "text": f"{partner.name} unlocked: {dict(ACHIEVEMENTS).get(a.achievement_key, a.achievement_key)}"})
    if couple:
        rooms = db.query(models.StudyRoom).filter(
            models.StudyRoom.couple_id == couple.id
        ).order_by(models.StudyRoom.created_at).all()
        for i, r in enumerate(rooms):
            label = "First Study Date" if i == 0 else f"Study Date: {r.name}"
            events.append({"date": iso(r.created_at), "kind": "study_date", "text": label})
        goals = db.query(models.Goal).filter(
            models.Goal.couple_id == couple.id, models.Goal.scope == "couple"
        ).all()
        for g in goals:
            events.append({"date": iso(g.created_at), "kind": "goal",
                           "text": f"Shared goal created: {g.title}"})
    events.sort(key=lambda e: e["date"] or "")
    return events


# --------------------------------------------------------- analytics API

@app.get("/api/analytics")
def analytics(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    now = utcnow()

    def build(uid: int) -> dict:
        sessions = ended_sessions(db, uid)
        per_day: dict[str, float] = {}
        per_hour: dict[int, float] = {}
        by_type: dict[str, int] = {}
        durations = []
        for s in sessions:
            secs = session_seconds(s)
            durations.append(secs)
            per_day[s.started_at.date().isoformat()] = per_day.get(s.started_at.date().isoformat(), 0.0) + secs
            per_hour[s.started_at.hour] = per_hour.get(s.started_at.hour, 0.0) + secs
            by_type[s.session_type] = by_type.get(s.session_type, 0) + 1
        last_28 = []
        for i in range(27, -1, -1):
            d = (now - timedelta(days=i)).date().isoformat()
            last_28.append({"date": d, "seconds": round(per_day.get(d, 0.0), 1)})
        pomodoros = [s for s in sessions if s.session_type == "Pomodoro"]
        best_hour = max(per_hour, key=per_hour.get) if per_hour else None
        return {
            "total_seconds": round(sum(durations), 1),
            "session_count": len(sessions),
            "average_daily_seconds": round(
                sum(per_day.values()) / max(1, len(per_day)), 1
            ) if per_day else 0,
            "average_session_seconds": round(sum(durations) / len(durations), 1) if durations else 0,
            "daily_last_28": last_28,
            "by_subject": user_summary(db, uid)["by_subject"],
            "by_type": by_type,
            "pomodoro_count": len(pomodoros),
            "streak_days": current_streak(db, uid),
            "most_productive_hour": best_hour,
        }

    mine = build(user.id)
    partner_data = build(partner.id) if partner else None
    focus_compat = None
    if partner:
        # Overlapping productive hours, computed from real history only.
        def hour_hist(uid: int) -> dict[int, float]:
            hist: dict[int, float] = {}
            for s in ended_sessions(db, uid):
                hist[s.started_at.hour] = hist.get(s.started_at.hour, 0.0) + session_seconds(s)
            return hist

        h1, h2 = hour_hist(user.id), hour_hist(partner.id)
        overlap = sorted(
            ((h, min(h1.get(h, 0), h2.get(h, 0))) for h in range(24)),
            key=lambda x: -x[1],
        )
        top = [h for h, v in overlap if v > 0][:3]
        focus_compat = {
            "shared_productive_hours": top,
            "message": (
                f"You both study most between {top[0]}:00 and {top[-1] + 1}:00"
                if top else "Not enough shared history yet to find overlapping productive hours."
            ),
        }
    combined = None
    if partner_data:
        combined = {
            "total_seconds": mine["total_seconds"] + partner_data["total_seconds"],
            "session_count": mine["session_count"] + partner_data["session_count"],
            "contributions": {user.id: mine["total_seconds"], partner.id: partner_data["total_seconds"]},
        }
    return {"mine": mine, "partner": partner_data, "combined": combined,
            "focus_compatibility": focus_compat}


@app.get("/api/reports/weekly")
def weekly_report(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, partner = couple_of(db, user)
    now = utcnow()
    week_start = now.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=now.weekday())
    week_end = week_start + timedelta(days=7)

    def week_stats(uid: int) -> dict:
        rows = [s for s in ended_sessions(db, uid) if week_start <= s.started_at < week_end]
        by_subject: dict[str, float] = {}
        for s in rows:
            by_subject[s.subject_name or "Unspecified"] = (
                by_subject.get(s.subject_name or "Unspecified", 0.0) + session_seconds(s)
            )
        top_subject = max(by_subject, key=by_subject.get) if by_subject else None
        return {
            "seconds": round(sum(session_seconds(s) for s in rows), 1),
            "sessions": len(rows),
            "top_subject": top_subject,
        }

    mine = week_stats(user.id)
    partner_stats = week_stats(partner.id) if partner else None
    new_achievements = [
        a.achievement_key for a in db.query(models.UserAchievement).filter(
            models.UserAchievement.user_id == user.id,
            models.UserAchievement.awarded_at >= week_start,
        ).all()
    ]
    return {
        "week_start": week_start.date().isoformat(),
        "mine": mine,
        "partner": partner_stats,
        "combined_seconds": mine["seconds"] + (partner_stats["seconds"] if partner_stats else 0),
        "shared_sessions": len([
            s for s in ended_sessions(db, user.id)
            if s.room_id and week_start <= s.started_at < week_end
        ]),
        "new_achievements": new_achievements,
        "streak_days": current_streak(db, user.id),
    }


@app.get("/api/export/sessions.csv")
def export_sessions_csv(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["id", "started_at", "ended_at", "subject", "topic", "type", "duration_seconds"])
    for s in sorted(ended_sessions(db, user.id), key=lambda x: x.started_at):
        writer.writerow([s.id, iso(s.started_at), iso(s.ended_at), s.subject_name,
                         s.topic, s.session_type, round(session_seconds(s), 1)])
    return PlainTextResponse(
        buf.getvalue(), media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=duora-sessions.csv"},
    )


# ---------------------------------------------------------------- AI API

class AskIn(BaseModel):
    question: str


def _citations(db: DbSession, chunks) -> list[dict]:
    out = []
    for c in chunks:
        f = db.get(models.VaultFile, c.file_id)
        out.append({
            "file_id": c.file_id,
            "file_name": f.name if f else "document",
            "chunk_index": c.chunk_index,
            "excerpt": c.text[:220],
        })
    return out


@app.post("/api/ai/ask")
def ai_ask(body: AskIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    couple, _ = couple_of(db, user)
    chunks, _tokens = ai_mod.retrieve(db, user, couple.id if couple else None, body.question)
    citations = _citations(db, chunks)
    if not chunks:
        return {
            "status": "no_sources",
            "found_sources": False,
            "answer": "I couldn't find anything relevant in the documents you have access to, so I won't guess. Upload study material to your vault and ask again.",
            "citations": [],
            "retrieval": "lexical (token overlap) over authorised documents only",
        }
    if not settings.GROQ_API_KEY:
        return {
            "status": "generation_pending",
            "found_sources": True,
            "answer": None,
            "message": "Relevant passages were found (see citations), but AI generation is pending — GROQ_API_KEY is not configured on the server, so no answer has been generated rather than invented.",
            "citations": citations,
            "retrieval": "lexical (token overlap) over authorised documents only",
        }
    context = "\n\n".join(f"[Source: {c['file_name']}]\n{ch.text}" for c, ch in zip(citations, chunks))
    messages = [
        {"role": "system", "content": "You are Duora's study assistant. Answer ONLY from the provided document excerpts. If the excerpts do not contain the answer, say so plainly. Cite source file names inline."},
        {"role": "user", "content": f"Document excerpts:\n{context}\n\nQuestion: {body.question}"},
    ]
    text, err = ai_mod.groq_chat(messages)
    if err:
        return {
            "status": "provider_error",
            "found_sources": True,
            "answer": None,
            "message": f"AI provider call failed ({err}). Your retrieved sources are shown below; no answer was fabricated.",
            "citations": citations,
        }
    return {
        "status": "answered",
        "found_sources": True,
        "answer": text,
        "citations": citations,
        "model": settings.GROQ_MODEL,
        "retrieval": "lexical (token overlap) over authorised documents only",
    }


class GenerateIn(BaseModel):
    topic: str | None = None
    file_id: int | None = None


def _generation_context(db: DbSession, user: models.User, body: GenerateIn) -> tuple[str, list[dict]] | None:
    couple, _ = couple_of(db, user)
    query = body.topic or ""
    if body.file_id:
        f = db.get(models.VaultFile, body.file_id)
        if f and can_access_file(db, user, f):
            chunks = db.query(models.DocumentChunk).filter(
                models.DocumentChunk.file_id == f.id
            ).order_by(models.DocumentChunk.chunk_index).limit(6).all()
            if chunks:
                return "\n\n".join(c.text for c in chunks), _citations(db, chunks)
    if query:
        chunks, _ = ai_mod.retrieve(db, user, couple.id if couple else None, query)
        if chunks:
            return "\n\n".join(c.text for c in chunks), _citations(db, chunks)
    return None


@app.post("/api/ai/quiz")
def ai_quiz(body: GenerateIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    ctx = _generation_context(db, user, body)
    if not ctx:
        return {"status": "no_sources", "message": "No authorised document content matched — upload material or name a topic covered by your documents."}
    context, citations = ctx
    if not settings.GROQ_API_KEY:
        return {"status": "generation_pending", "message": "Quiz generation is pending — GROQ_API_KEY is not configured on the server.", "citations": citations}
    text, err = ai_mod.groq_chat([
        {"role": "system", "content": "Generate a quiz ONLY from the provided material. Reply with a JSON array of objects: {question, type: 'mcq'|'true_false'|'short', options (array, mcq only), answer, explanation}. No prose outside the JSON."},
        {"role": "user", "content": context[:6000]},
    ])
    if err:
        return {"status": "provider_error", "message": f"AI provider call failed ({err}).", "citations": citations}
    try:
        start, end = text.index("["), text.rindex("]") + 1
        questions = json.loads(text[start:end])
    except Exception:
        return {"status": "provider_error", "message": "The AI response could not be parsed as a quiz.", "raw": text[:500]}
    quiz = models.GeneratedQuiz(user_id=user.id, title=f"Quiz: {body.topic or 'your documents'}",
                                 content=json.dumps(questions))
    db.add(quiz)
    db.commit()
    return {"status": "generated", "quiz_id": quiz.id, "questions": questions, "citations": citations}


@app.post("/api/ai/flashcards")
def ai_flashcards(body: GenerateIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    ctx = _generation_context(db, user, body)
    if not ctx:
        return {"status": "no_sources", "message": "No authorised document content matched — upload material or name a topic covered by your documents."}
    context, citations = ctx
    if not settings.GROQ_API_KEY:
        return {"status": "generation_pending", "message": "Flashcard generation is pending — GROQ_API_KEY is not configured on the server.", "citations": citations}
    text, err = ai_mod.groq_chat([
        {"role": "system", "content": "Create flashcards ONLY from the provided material. Reply with a JSON array of {front, back}. No prose outside the JSON."},
        {"role": "user", "content": context[:6000]},
    ])
    if err:
        return {"status": "provider_error", "message": f"AI provider call failed ({err}).", "citations": citations}
    try:
        start, end = text.index("["), text.rindex("]") + 1
        cards = json.loads(text[start:end])
    except Exception:
        return {"status": "provider_error", "message": "The AI response could not be parsed as flashcards.", "raw": text[:500]}
    deck = models.FlashcardDeck(user_id=user.id, title=f"Flashcards: {body.topic or 'your documents'}",
                                 cards=json.dumps(cards))
    db.add(deck)
    db.commit()
    return {"status": "generated", "deck_id": deck.id, "cards": cards, "citations": citations}


@app.get("/api/ai/library")
def ai_library(user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    decks = db.query(models.FlashcardDeck).filter(models.FlashcardDeck.user_id == user.id).all()
    quizzes = db.query(models.GeneratedQuiz).filter(models.GeneratedQuiz.user_id == user.id).all()
    return {
        "flashcard_decks": [
            {"id": d.id, "title": d.title, "cards": json.loads(d.cards or "[]")} for d in decks
        ],
        "quizzes": [
            {"id": q.id, "title": q.title, "questions": json.loads(q.content or "[]")} for q in quizzes
        ],
    }


class PlanIn(BaseModel):
    exam_name: str
    exam_date: str
    syllabus: str
    hours_per_day: float | None = None


@app.post("/api/ai/planner")
def ai_planner(body: PlanIn, user: models.User = Depends(get_current_user), db: DbSession = Depends(get_db)):
    """Deterministic planner: distributes syllabus topics across the
    days until the exam with revision buffers. Editable by design — it
    returns a plan, it never writes over the user's schedule."""
    try:
        exam_date = datetime.fromisoformat(body.exam_date.replace("Z", "")).date()
    except Exception:
        raise HTTPException(400, "Invalid exam_date")
    today = utcnow().date()
    days_left = max(1, (exam_date - today).days)
    topics = [t.strip() for t in (body.syllabus or "").replace("\n", ",").split(",") if t.strip()]
    if not topics:
        raise HTTPException(400, "Provide at least one syllabus topic")
    hours = body.hours_per_day or 2
    plan = []
    study_days = max(1, int(days_left * 0.8))
    for i in range(days_left):
        day = today + timedelta(days=i)
        if i < study_days:
            topic = topics[i % len(topics)]
            kind = "Study" if i < len(topics) else "Practice"
            plan.append({"date": day.isoformat(), "kind": kind, "topic": topic,
                         "minutes": int(hours * 60)})
        else:
            plan.append({"date": day.isoformat(), "kind": "Revision / buffer",
                         "topic": "Revise all topics + mock practice",
                         "minutes": int(hours * 60)})
    return {"exam_name": body.exam_name, "days_left": days_left, "plan": plan, "editable": True}


# --------------------------------------------------------- integrations

@app.get("/api/integrations")
def integrations(user: models.User = Depends(get_current_user)):
    return {
        "livekit": {
            "configured": livekit_configured(),
            "url": settings.LIVEKIT_URL or None,
            "api_key_tail": masked_tail(settings.LIVEKIT_API_KEY),
        },
        "groq": {
            "configured": bool(settings.GROQ_API_KEY),
            "api_key_tail": masked_tail(settings.GROQ_API_KEY),
            "model": settings.GROQ_MODEL,
            "fallback_model": settings.GROQ_MODEL_FALLBACK,
        },
        "supabase": {
            "configured": bool(settings.SUPABASE_URL and settings.SUPABASE_SECRET_KEY),
            "url": settings.SUPABASE_URL or None,
            "publishable_key_tail": masked_tail(settings.SUPABASE_PUBLISHABLE_KEY),
            "note": "Banked for the production port (Auth/Storage/RLS). This deployment runs on DATABASE_URL (Supabase Postgres on Render).",
        },
        "database": {
            "kind": "postgres" if settings.DATABASE_URL.startswith("postgres") else "sqlite (local)",
        },
    }


# ------------------------------------------------------------ frontend

if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def index():
    index_file = FRONTEND_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return JSONResponse({"service": "duora", "status": "ok", "frontend": "not built"})


@app.get("/{path:path}")
def spa_fallback(path: str):
    if path.startswith("api/") or path == "health":
        raise HTTPException(404, "Not found")
    candidate = FRONTEND_DIR / path
    if candidate.is_file():
        return FileResponse(str(candidate))
    index_file = FRONTEND_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    raise HTTPException(404, "Not found")
