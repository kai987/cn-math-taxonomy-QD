#!/usr/bin/env python3
"""Check the fixed 25-item review without conflating formal and contextual proof."""
import json
from pathlib import Path
from check_manual_review import check_manual_boundaries, review_errors as validate_review
from math_models import MODEL_PATH

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / 'data/answer_review_remaining_25.json'
SCOPE_SHA256 = '20684d59a1361dda55caa90cf78599c069f3581b7d5fc0d821ce828c1f980e95'
BASELINE = 'da996734dd09570a6545a9d7e250d76f4167a30b'


def review_errors(questions, review, records, topics=None):
    errors = validate_review(questions, review, records, topics, scope_count=25,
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
    print('PASS: all 25 references, formal evidence and contextual grading boundaries are current')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
