"""AI layer: document extraction, chunking, lexical retrieval, Groq.

Rules (from the PRD, non-negotiable):
- Retrieval runs ONLY over documents the asking user is authorised to
  see: their own private files, files explicitly shared with them, and
  shared-vault files of their own couple.
- Retrieval is lexical (token overlap with stopwords removed) and is
  labelled as such — there is no embedding provider in this deployment.
- If retrieval finds nothing, the answer is an honest refusal.
- If GROQ_API_KEY is not set, generation is reported as pending — the
  retrieved sources are still shown, but no answer is fabricated.
"""
import io
import re

import httpx
from sqlalchemy.orm import Session

from . import models
from .config import settings

STOPWORDS = set(
    "a an the is are was were what which who whom whose when where why how "
    "in on of to for and or with from by at as it its this that these those "
    "there here do does did can could should would i you he she we they my "
    "your his her our their me him us them about into over under between".split()
)

ALLOWED_UPLOAD_EXTS = {
    ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".txt", ".csv", ".xls",
    ".xlsx", ".jpg", ".jpeg", ".png", ".webp",
}


def extract_text(name: str, data: bytes) -> str:
    """Extract text where honestly possible. Returns '' when the file
    has no extractable text (e.g. a scanned-image PDF or a photo)."""
    lower = name.lower()
    try:
        if lower.endswith((".txt", ".csv")):
            return data.decode("utf-8", errors="replace")
        if lower.endswith(".pdf"):
            from pypdf import PdfReader

            reader = PdfReader(io.BytesIO(data))
            return "\n".join((page.extract_text() or "") for page in reader.pages)
        if lower.endswith((".docx", ".pptx", ".xlsx")):
            # Office Open XML is a zip of XML — pull the text nodes.
            import zipfile

            texts: list[str] = []
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                for item in zf.namelist():
                    if item.endswith(".xml"):
                        xml = zf.read(item).decode("utf-8", errors="ignore")
                        texts.extend(re.findall(r">([^<]{2,})<", xml))
            return " ".join(texts)
    except Exception:
        return ""
    return ""


def chunk_text(text: str, size: int = 900, overlap: int = 120) -> list[str]:
    text = re.sub(r"\s+", " ", text or "").strip()
    if not text:
        return []
    chunks, i = [], 0
    while i < len(text):
        chunks.append(text[i : i + size])
        i += size - overlap
    return chunks


def rebuild_chunks(db: Session, file: models.VaultFile) -> int:
    db.query(models.DocumentChunk).filter(
        models.DocumentChunk.file_id == file.id
    ).delete()
    chunks = chunk_text(file.text_content or "")
    for idx, chunk in enumerate(chunks):
        db.add(models.DocumentChunk(file_id=file.id, chunk_index=idx, text=chunk))
    db.commit()
    return len(chunks)


def authorised_file_ids(db: Session, user: models.User, couple_id: int | None) -> set[int]:
    ids: set[int] = set()
    own = db.query(models.VaultFile.id).filter(models.VaultFile.owner_id == user.id).all()
    ids.update(r[0] for r in own)
    shared_with_me = (
        db.query(models.FileShare.file_id)
        .filter(models.FileShare.shared_with == user.id)
        .all()
    )
    ids.update(r[0] for r in shared_with_me)
    if couple_id:
        shared_vault = (
            db.query(models.VaultFile.id)
            .filter(
                models.VaultFile.scope == "shared",
                models.VaultFile.couple_id == couple_id,
            )
            .all()
        )
        ids.update(r[0] for r in shared_vault)
    return ids


def retrieve(db: Session, user: models.User, couple_id: int | None, question: str, limit: int = 5):
    """Lexical retrieval over authorised chunks only."""
    tokens = {
        t for t in re.findall(r"[a-z0-9]+", question.lower())
        if len(t) > 2 and t not in STOPWORDS
    }
    if not tokens:
        return [], tokens
    allowed = authorised_file_ids(db, user, couple_id)
    if not allowed:
        return [], tokens
    chunks = (
        db.query(models.DocumentChunk)
        .filter(models.DocumentChunk.file_id.in_(allowed))
        .all()
    )
    scored = []
    for chunk in chunks:
        words = re.findall(r"[a-z0-9]+", chunk.text.lower())
        word_set = set(words)
        score = sum(1 for t in tokens if t in word_set)
        # small frequency bonus, capped
        score += min(3, sum(words.count(t) for t in tokens if t in word_set) // 4)
        if score > 0:
            scored.append((score, chunk))
    scored.sort(key=lambda x: (-x[0], x[1].chunk_index))
    return [c for _, c in scored[:limit]], tokens


def groq_chat(messages: list[dict]) -> tuple[str | None, str | None]:
    """Call Groq chat completions. Returns (text, error).

    Uses the configured model, falling back to GROQ_MODEL_FALLBACK when
    the primary model is reported missing — the exact behaviour the
    SalesPilot deployment needed when a model was retired.
    """
    if not settings.GROQ_API_KEY:
        return None, "not_configured"
    headers = {
        "Authorization": f"Bearer {settings.GROQ_API_KEY}",
        "Content-Type": "application/json",
    }
    for model in [settings.GROQ_MODEL, settings.GROQ_MODEL_FALLBACK]:
        try:
            # trust_env=False: a stray proxy env var must not break the
            # direct provider call (this bit us in the sandbox).
            with httpx.Client(trust_env=False, timeout=60) as client:
                resp = client.post(
                    "https://api.groq.com/openai/v1/chat/completions",
                    headers=headers,
                    json={"model": model, "messages": messages, "temperature": 0.3},
                )
            if resp.status_code == 404 and "model_not_found" in resp.text:
                continue
            resp.raise_for_status()
            return resp.json()["choices"][0]["message"]["content"], None
        except Exception as exc:  # network / provider errors surface honestly
            return None, f"provider_error: {exc.__class__.__name__}"
    return None, "provider_error: model_not_found"
