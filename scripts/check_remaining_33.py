#!/usr/bin/env python3
"""Check the fixed 33-item review without conflating formal and contextual proof."""
import json
from pathlib import Path
from check_manual_review import check_manual_boundaries, review_errors as validate_review
from math_models import MODEL_PATH

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / 'data/answer_review_remaining_33.json'
SCOPE_SHA256 = '30d3fba95873b83062d173b43e6e900523460d90d82cd8bdcfc920e6ffe03c4a'
BASELINE = 'cece87ad810f963670d61a62f0adb4a1399d4393'


def review_errors(questions, review, records, topics=None):
    errors = validate_review(questions, review, records, topics, scope_count=33,
                             scope_sha256=SCOPE_SHA256, baseline=BASELINE)
    errors.extend(check_manual_boundaries(questions, review))
    return errors


def main():
    questions = json.loads((ROOT / 'data/questions.json').read_text())
    review = json.loads(PATH.read_text())
    records = json.loads(MODEL_PATH.read_text())['models']
    topics = json.loads((ROOT / 'data/topics.json').read_text())
    errors = review_errors(questions, review, records, topics)
    for error in errors:
        print(error)
    if errors:
        return 1
    print('PASS: all 33 references, formal evidence and contextual grading boundaries are current')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
