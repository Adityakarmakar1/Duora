#!/usr/bin/env python3
"""End-to-end verification for a running Duora instance.

Usage:
    BASE_URL=http://localhost:8000 python scripts/verify_e2e.py

Creates two fresh accounts and exercises the core contract: couple
invite, timestamp-based sessions, vault privacy + explicit sharing,
Study Date room token minting, honest AI behaviour, and analytics.
Prints one line per check and exits non-zero if any check fails.
"""
import base64
import json
import os
import sys
import time
import uuid

import httpx

BASE = os.environ.get("BASE_URL", "http://localhost:8000").rstrip("/")
results = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def main() -> int:
    suffix = uuid.uuid4().hex[:8]
    email_a, email_b = f"alice-{suffix}@example.com", f"bob-{suffix}@example.com"
    with httpx.Client(base_url=BASE, timeout=30, trust_env=False) as c:
        r = c.get("/health")
        check("health 200", r.status_code == 200, f"-> {r.status_code}")
        r = c.get("/")
        check("homepage 200", r.status_code == 200 and "Duora" in r.text, f"-> {r.status_code}")

        ra = c.post("/api/auth/register", json={"email": email_a, "password": "test-pass-123", "name": "Alice"})
        rb = c.post("/api/auth/register", json={"email": email_b, "password": "test-pass-123", "name": "Bob"})
        check("register two users", ra.status_code == 200 and rb.status_code == 200,
              f"-> {ra.status_code}/{rb.status_code}")
        ta, tb = ra.json()["token"], rb.json()["token"]

        inv = c.post("/api/invitations", headers=auth(ta))
        check("create invitation", inv.status_code == 200, f"-> {inv.status_code}")
        code = inv.json()["code"]
        acc = c.post("/api/invitations/accept", headers=auth(tb), json={"code": code})
        me_b = c.get("/api/me", headers=auth(tb))
        check("accept invitation / couple formed",
              acc.status_code == 200 and me_b.json().get("partner", {}).get("email") == email_a,
              f"accept -> {acc.status_code}")
        again = c.post("/api/invitations/accept", headers=auth(tb), json={"code": code})
        check("invite is single-use", again.status_code in (400, 404, 409), f"-> {again.status_code}")

        subj = c.post("/api/subjects", headers=auth(ta), json={"name": "Data Structures"})
        check("create subject", subj.status_code == 200, f"-> {subj.status_code}")
        sid = subj.json()["id"]

        start = c.post("/api/sessions/start", headers=auth(ta),
                       json={"subject_id": sid, "topic": "BST", "session_type": "Individual Study"})
        check("start session", start.status_code == 200, f"-> {start.status_code}")
        sess_id = start.json()["id"]
        dup = c.post("/api/sessions/start", headers=auth(ta), json={"subject_id": sid})
        check("duplicate session prevented", dup.status_code == 409, f"-> {dup.status_code}")
        time.sleep(1.3)
        c.post(f"/api/sessions/{sess_id}/pause", headers=auth(ta))
        time.sleep(0.4)
        c.post(f"/api/sessions/{sess_id}/resume", headers=auth(ta))
        end = c.post(f"/api/sessions/{sess_id}/end", headers=auth(ta))
        dur = end.json().get("duration_seconds", 0)
        check("end session, duration from timestamps (pause excluded)",
              end.status_code == 200 and 0.8 < dur < 1.9, f"duration={dur}s")

        txt = ("A binary search tree is a node-based binary tree where each "
               "node's left subtree contains only smaller values and the "
               "right subtree contains only larger values. Searching a "
               "balanced binary search tree takes logarithmic time.")
        up = c.post("/api/vault/upload", headers=auth(ta),
                    files={"file": ("bst-notes.txt", txt.encode(), "text/plain")},
                    data={"scope": "private"})
        check("upload TXT to private vault", up.status_code == 200 and up.json().get("chunks", 0) >= 1,
              f"-> {up.status_code}, chunks={up.json().get('chunks')}")
        file_id = up.json()["id"]

        dl_b = c.get(f"/api/vault/files/{file_id}/download", headers=auth(tb))
        check("partner CANNOT download private file", dl_b.status_code in (403, 404),
              f"-> {dl_b.status_code}")
        ask_b = c.post("/api/ai/ask", headers=auth(tb),
                       json={"question": "How does a binary search tree organise values?"})
        check("partner AI retrieval sees nothing private",
              ask_b.json().get("found_sources") is False, f"status={ask_b.json().get('status')}")

        share = c.post(f"/api/vault/files/{file_id}/share", headers=auth(ta))
        dl_b2 = c.get(f"/api/vault/files/{file_id}/download", headers=auth(tb))
        check("partner CAN download after explicit share",
              share.status_code == 200 and dl_b2.status_code == 200 and b"binary search tree" in dl_b2.content,
              f"share -> {share.status_code}, download -> {dl_b2.status_code}")

        ask_a = c.post("/api/ai/ask", headers=auth(ta),
                       json={"question": "How does a binary search tree organise values?"})
        aj = ask_a.json()
        honest = aj.get("status") in ("answered", "generation_pending") and len(aj.get("citations", [])) >= 1
        if aj.get("status") == "generation_pending":
            honest = honest and aj.get("answer") is None
        check("AI ask: sources cited, no fabricated answer without a key",
              honest, f"status={aj.get('status')}, citations={len(aj.get('citations', []))}")
        ask_off = c.post("/api/ai/ask", headers=auth(ta),
                         json={"question": "What is the capital of France?"})
        check("AI off-topic question honestly refused",
              ask_off.json().get("found_sources") is False, f"status={ask_off.json().get('status')}")

        room = c.post("/api/rooms", headers=auth(ta), json={"name": "Evening Study Date", "expected_minutes": 50})
        check("create Study Date room", room.status_code == 200, f"-> {room.status_code}")
        room_id = room.json()["id"]
        chat = c.post(f"/api/rooms/{room_id}/chat", headers=auth(tb), json={"text": "Ready when you are!"})
        msgs = c.get(f"/api/rooms/{room_id}/chat", headers=auth(ta))
        check("room chat persisted across partners",
              chat.status_code == 200 and len(msgs.json()) == 1, f"messages={len(msgs.json())}")
        tok = c.post(f"/api/rooms/{room_id}/token", headers=auth(ta))
        tj = tok.json()
        if tj.get("configured"):
            parts = tj["token"].split(".")
            payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
            ok = len(parts) == 3 and payload.get("video", {}).get("room") == tj["room_name"]
            check("LiveKit-shaped JWT minted, scoped to the room", ok,
                  f"room={payload.get('video', {}).get('room')}")
        else:
            check("LiveKit-shaped JWT minted, scoped to the room", False,
                  "server reports LiveKit not configured (set dummy env to test this path)")

        ana = c.get("/api/analytics", headers=auth(ta))
        total = ana.json()["mine"]["total_seconds"]
        check("analytics totals match the created session",
              abs(total - dur) < 1.5, f"analytics={total}s vs session={dur}s")
        csv_r = c.get("/api/export/sessions.csv", headers=auth(ta))
        check("CSV export contains the session",
              csv_r.status_code == 200 and "Data Structures" in csv_r.text, f"-> {csv_r.status_code}")
        integ = c.get("/api/integrations", headers=auth(ta))
        ij = integ.json()
        tails = [
            ij["livekit"]["api_key_tail"], ij["groq"]["api_key_tail"],
            ij["supabase"]["publishable_key_tail"],
        ]
        leaked = any(t and not t.startswith("••••") for t in tails)
        body = integ.text
        leaked = leaked or "test-secret" in body or "APItestkey123" in body
        check("integrations expose masked tails only", not leaked, f"tails={tails}")

    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
