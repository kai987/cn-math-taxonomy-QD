#!/usr/bin/env python3
"""Check the fixed 41-item review without conflating formal and contextual proof."""
import json
from pathlib import Path
from check_manual_review import check_manual_boundaries, review_errors as validate_review
from math_models import MODEL_PATH

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / 'data/answer_review_remaining_41.json'
SCOPE_SHA256 = '0c1f42731a0de1dbce91e3707da802e6382df3543b7ea3f8e56c5e29370ca198'
BASELINE = '6be686d53f2a9c854b75d4e88549304b2e3373c3'


def review_errors(questions, review, records, topics=None):
    errors = validate_review(questions, review, records, topics, scope_count=41,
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
    print('PASS: all 41 references, formal evidence and contextual grading boundaries are current')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
