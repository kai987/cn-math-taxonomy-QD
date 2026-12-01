#!/usr/bin/env python3
"""Recompute the question ID partition and verify the audited inputs."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
BASELINE = "be357c0af72d88c2bdd8c02ea7169424e1eb6de9"
BANK = "data/questions.json"
REVIEW = "data/answer_review_2026-10-30.json"
AUDIT = "data/review_coverage_audit.json"


def check(root):
    def read(name):
        return json.loads((root / name).read_text(encoding="utf-8"))

    audit = read(AUDIT)
    if audit["baseline_commit"] != BASELINE:
        raise ValueError("coverage audit baseline differs from the original review baseline")

    inputs = {BANK, "data/topics.json", "data/verification_models.json",
              "data/verification_report.json", "scripts/primary_recheck.py",
              "tests/test_primary_recheck.py", REVIEW}
    inputs.update(p.relative_to(root).as_posix() for p in (root / "data").glob("answer_review_remaining_*.json"))
    hashes = audit["input_sha256"]
    if set(hashes) != inputs:
        raise ValueError(f"audited input inventory differs: {sorted(set(hashes) ^ inputs)}")
    for name in sorted(inputs):
        if hashlib.sha256((root / name).read_bytes()).hexdigest() != hashes[name]:
            raise ValueError(f"audited input has changed: {name}")

    original = json.loads(subprocess.check_output(["git", "show", f"{BASELINE}:{BANK}"], cwd=root))
    questions = read(BANK)
    current = {q["id"]: q for q in questions}
    original_ids = {q["id"] for q in original}
    if len(current) != len(questions) or len(original_ids) != len(original):
        raise ValueError("duplicate question IDs in current bank or baseline")
    expected_review = {q["id"] for q in original if not q.get("verify")}
    entries = read(REVIEW)["entries"]
    reviewed = {entry["id"] for entry in entries}
    if reviewed != expected_review or len(reviewed) != len(entries):
        raise ValueError("detailed review IDs differ from the original unverified question IDs")

    verified = {q["id"] for q in original if q.get("verify")}
    changed = {q["id"] for q in original if q["id"] in verified and current.get(q["id"]) != q}
    unchanged = verified - changed
    covered = unchanged | reviewed
    pending = set(current) - covered
    groups = {
        "original_verified_unchanged_ids": unchanged,
        "original_verified_changed_ids": changed,
        "detailed_review_ids": reviewed,
        "overlap_ids": unchanged & reviewed,
        "pending_review_ids": pending,
        "unknown_coverage_ids": covered - set(current),
    }
    if pending or changed or set(current) != original_ids:
        raise ValueError(f"question coverage has changed: pending={sorted(pending)}, "
                         f"changed={sorted(changed)}, removed={sorted(original_ids - set(current))}")
    for key, ids in groups.items():
        if sorted(audit["inventory_partition"][key]) != sorted(ids):
            raise ValueError(f"recorded ID list disagrees with recomputed coverage: {key}")
    counts = {"total_questions": len(current), "evidence_covered_questions": len(covered),
              "pending_review_questions": len(pending), "current_detailed_review_questions": len(reviewed),
              "previously_verified_unchanged_rechecked": len(unchanged)}
    for key, count in counts.items():
        if audit["summary"][key] != count:
            raise ValueError(f"recorded count disagrees with recomputed coverage: {key}")
    return counts


if __name__ == "__main__":
    try:
        counts = check(ROOT)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Coverage check failed: {exc}")
    print(f"PASS: {counts['evidence_covered_questions']} questions covered, "
          f"{counts['pending_review_questions']} pending")
