"""Relational model for Duora.

Mirrors the hosted app's data model: independent users, a couple
workspace with at most two members, timestamp-based study sessions,
private/shared vault files (bytes stored as DB blobs so they survive
Render's ephemeral filesystem), Study Date rooms, gamification, and AI
document chunks that always preserve the owning document's permissions.
"""
from datetime import datetime, timezone

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    LargeBinary,
    String,
    Text,
    TypeDecorator,
    UniqueConstraint,
)


def utcnow() -> datetime:
    # Naive UTC everywhere: SQLite does not preserve tzinfo, and mixing
    # aware/naive datetimes breaks subtraction. All stored times are UTC.
    return datetime.now(timezone.utc).replace(tzinfo=None)


from .db import Base  # noqa: E402

class NaiveUTCDateTime(TypeDecorator):
    """DateTime that always returns naive UTC from the database.

    Postgres returns timezone-aware datetimes for timestamptz columns
    while SQLite returns naive ones; the app does all arithmetic with
    naive UTC (see utcnow), so strip/convert tzinfo on the way out —
    otherwise comparisons like ``inv.expires_at < utcnow()`` raise
    TypeError on Postgres (the live invite-accept 500).
    """

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_result_value(self, value, dialect):
        if value is not None and value.tzinfo is not None:
            return value.astimezone(timezone.utc).replace(tzinfo=None)
        return value

    def process_bind_param(self, value, dialect):
        if value is not None and value.tzinfo is not None:
            return value.astimezone(timezone.utc).replace(tzinfo=None)
        return value



class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    email = Column(String(320), unique=True, nullable=False, index=True)
    name = Column(String(120), nullable=False)
    password_hash = Column(String(255), nullable=False)
    theme = Column(String(10), default="dark")
    # Privacy: what the partner may see (JSON object of booleans).
    privacy = Column(Text, default='{"share_activity": true, "share_subject": true, "share_schedule": true}')
    daily_goal_minutes = Column(Integer, default=120)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Couple(Base):
    __tablename__ = "couples"
    id = Column(Integer, primary_key=True)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class CoupleMember(Base):
    __tablename__ = "couple_members"
    __table_args__ = (UniqueConstraint("user_id"), UniqueConstraint("couple_id", "user_id"))
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    joined_at = Column(NaiveUTCDateTime(), default=utcnow)


class Invitation(Base):
    __tablename__ = "invitations"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=False)
    code = Column(String(32), unique=True, nullable=False, index=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    expires_at = Column(NaiveUTCDateTime(), nullable=False)
    used_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    revoked = Column(Boolean, default=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Subject(Base):
    __tablename__ = "subjects"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String(160), nullable=False)
    color = Column(String(16), default="#A78BFA")
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class StudySession(Base):
    """A study session. Duration is ALWAYS derived from stored
    timestamps: (ended_at - started_at) - paused_seconds, where
    paused_seconds accumulates completed pause intervals. A currently
    open pause is tracked by pause_started_at."""
    __tablename__ = "study_sessions"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True, index=True)
    subject_id = Column(Integer, ForeignKey("subjects.id"), nullable=True)
    subject_name = Column(String(160), default="")
    topic = Column(String(200), default="")
    session_type = Column(String(40), default="Individual Study")
    goal = Column(String(300), default="")
    description = Column(Text, default="")
    status = Column(String(16), default="active")  # active | paused | ended | discarded
    started_at = Column(NaiveUTCDateTime(), nullable=False, default=utcnow)
    ended_at = Column(NaiveUTCDateTime(), nullable=True)
    pause_started_at = Column(NaiveUTCDateTime(), nullable=True)
    paused_seconds = Column(Float, default=0.0)
    # For manual entries only: the authoritative logged duration.
    manual_seconds = Column(Float, nullable=True)
    room_id = Column(Integer, ForeignKey("study_rooms.id"), nullable=True)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Goal(Base):
    __tablename__ = "goals"
    id = Column(Integer, primary_key=True)
    scope = Column(String(12), default="individual")  # individual | couple
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    title = Column(String(200), nullable=False)
    target_minutes = Column(Integer, nullable=False, default=60)
    period = Column(String(12), default="weekly")  # daily | weekly | monthly
    subject_name = Column(String(160), default="")
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Task(Base):
    __tablename__ = "tasks"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    shared = Column(Boolean, default=False)
    title = Column(String(200), nullable=False)
    description = Column(Text, default="")
    subject_name = Column(String(160), default="")
    priority = Column(String(10), default="medium")
    deadline = Column(NaiveUTCDateTime(), nullable=True)
    estimated_minutes = Column(Integer, default=30)
    done = Column(Boolean, default=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Exam(Base):
    __tablename__ = "exams"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    name = Column(String(200), nullable=False)
    exam_date = Column(NaiveUTCDateTime(), nullable=False)
    syllabus_percent = Column(Integer, default=0)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class VaultFolder(Base):
    __tablename__ = "vault_folders"
    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    scope = Column(String(10), default="private")  # private | shared
    name = Column(String(200), nullable=False)
    parent_id = Column(Integer, ForeignKey("vault_folders.id"), nullable=True)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class VaultFile(Base):
    __tablename__ = "vault_files"
    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    scope = Column(String(10), default="private")  # private | shared
    folder_id = Column(Integer, ForeignKey("vault_folders.id"), nullable=True)
    name = Column(String(300), nullable=False)
    mime = Column(String(120), default="application/octet-stream")
    size = Column(Integer, default=0)
    # File bytes live in the DB so uploads survive Render restarts
    # (Render's disk is ephemeral). See README — production port moves
    # these to Supabase Storage.
    data = Column(LargeBinary, nullable=False)
    tags = Column(String(300), default="")
    favourite = Column(Boolean, default=False)
    text_content = Column(Text, default="")  # extracted text for AI retrieval
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class FileShare(Base):
    __tablename__ = "file_shares"
    __table_args__ = (UniqueConstraint("file_id", "shared_with"),)
    id = Column(Integer, primary_key=True)
    file_id = Column(Integer, ForeignKey("vault_files.id"), nullable=False, index=True)
    shared_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    shared_with = Column(Integer, ForeignKey("users.id"), nullable=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class DocumentChunk(Base):
    __tablename__ = "document_chunks"
    id = Column(Integer, primary_key=True)
    file_id = Column(Integer, ForeignKey("vault_files.id"), nullable=False, index=True)
    chunk_index = Column(Integer, default=0)
    text = Column(Text, nullable=False)


class StudyRoom(Base):
    __tablename__ = "study_rooms"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    name = Column(String(200), default="Study Date")
    room_name = Column(String(80), unique=True, nullable=False)
    subject_name = Column(String(160), default="")
    message = Column(String(300), default="")
    scheduled_at = Column(NaiveUTCDateTime(), nullable=True)
    expected_minutes = Column(Integer, default=50)
    status = Column(String(16), default="open")  # open | closed
    silent_mode = Column(Boolean, default=False)
    notes = Column(Text, default="")
    whiteboard = Column(Text, default="")  # JSON stroke list
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class ChatMessage(Base):
    __tablename__ = "chat_messages"
    id = Column(Integer, primary_key=True)
    room_id = Column(Integer, ForeignKey("study_rooms.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    kind = Column(String(10), default="text")  # text | reaction
    text = Column(Text, nullable=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class MotivationNote(Base):
    __tablename__ = "motivation_notes"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=False)
    from_user = Column(Integer, ForeignKey("users.id"), nullable=False)
    to_user = Column(Integer, ForeignKey("users.id"), nullable=False)
    text = Column(Text, nullable=False)
    pinned = Column(Boolean, default=False)
    scheduled_at = Column(NaiveUTCDateTime(), nullable=True)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class CheckIn(Base):
    __tablename__ = "checkins"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    plan = Column(Text, default="")
    mood = Column(String(80), default="")
    priorities = Column(Text, default="")
    expected_minutes = Column(Integer, default=0)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Commitment(Base):
    __tablename__ = "commitments"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    text = Column(Text, nullable=False)
    deadline = Column(NaiveUTCDateTime(), nullable=True)
    done = Column(Boolean, default=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class UserAchievement(Base):
    __tablename__ = "user_achievements"
    __table_args__ = (UniqueConstraint("user_id", "achievement_key"),)
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    achievement_key = Column(String(60), nullable=False)
    awarded_at = Column(NaiveUTCDateTime(), default=utcnow)


class PointsEvent(Base):
    __tablename__ = "points_events"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    points = Column(Integer, nullable=False)
    reason = Column(String(200), default="")
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class PlantProgress(Base):
    __tablename__ = "plant_progress"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), unique=True, nullable=False)
    energy = Column(Integer, default=0)
    updated_at = Column(NaiveUTCDateTime(), default=utcnow)


class Challenge(Base):
    __tablename__ = "challenges"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String(200), nullable=False)
    target_minutes = Column(Integer, default=120)
    done = Column(Boolean, default=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class PartnerQuiz(Base):
    __tablename__ = "partner_quizzes"
    id = Column(Integer, primary_key=True)
    couple_id = Column(Integer, ForeignKey("couples.id"), nullable=True)
    from_user = Column(Integer, ForeignKey("users.id"), nullable=False)
    to_user = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String(200), nullable=False)
    questions = Column(Text, nullable=False, default="[]")  # JSON
    answers = Column(Text, default="")  # JSON, set when taken
    score = Column(Integer, nullable=True)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class GeneratedQuiz(Base):
    __tablename__ = "generated_quizzes"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String(200), default="AI Quiz")
    content = Column(Text, default="")  # JSON questions
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class FlashcardDeck(Base):
    __tablename__ = "flashcard_decks"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String(200), default="AI Flashcards")
    cards = Column(Text, default="[]")  # JSON [{front, back}]
    created_at = Column(NaiveUTCDateTime(), default=utcnow)


class Notification(Base):
    __tablename__ = "notifications"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    text = Column(Text, nullable=False)
    read = Column(Boolean, default=False)
    created_at = Column(NaiveUTCDateTime(), default=utcnow)
