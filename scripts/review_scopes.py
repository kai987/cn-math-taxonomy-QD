"""Historical review inputs and report fields, in their original report order."""
import json
from pathlib import Path

import check_answer_review
import check_remaining_review
import check_remaining_105
import check_manual_review
import check_remaining_63
import check_remaining_43
import check_remaining_41
import check_remaining_36
import check_remaining_33
import check_remaining_29
import check_remaining_25
import check_remaining_20
import check_remaining_16
import check_remaining_13

ROOT = Path(__file__).resolve().parents[1]
# Preserve each scope's published note, baseline and validator.
REVIEWS = (
    (532, check_answer_review,
     "逐题独立复核及固定判题回归不等于独立计算证明；无表达式的概念/开放题仍保留此边界。"),
    (455, check_remaining_review,
     "模型核验依赖题干到结构化输入的人工翻译；计算组件不计为整道开放题自动核验。"),
    (105, check_remaining_105,
     "保留完整题意推导和判题边界；概念的固定映射/答案快照不计为数学证明。"),
    (160, check_manual_review,
     "严格区分整题核验、开放题组件计算和语言/教学判断；未决模型不视为否定。"),
    (63, check_remaining_63,
     "数学关系和定义级转译单独验证；情境与偏好不以固定答案映射冒充证明。"),
    (43, check_remaining_43,
     "形式定义、数学关系与方法偏好/情境解释分开；没有可靠整题模型时只计组件。"),
    (41, check_remaining_41,
     "专用模型可核验完整开放题参考，但学生自由作答仍自评；组件与完整题意严格区分。"),
    (36, check_remaining_36,
     "完整参考模型、数学组件和情境/教材判断分别记录；所有开放题学生作答仍自评。"),
    (33, check_remaining_33,
     "坐标构造、样本空间与明确任务目标独立核验；未定义偏好和情境依据继续人工，开放作答仍自评。"),
    (29, check_remaining_29,
     "明确的几何/代数/信息保证与描述规范逐项核验，未给定的偏好或调查目标保留人工依据。"),
    (25, check_remaining_25,
     "明确的数学目标独立执行核验；未给比较准则、情境证据和开放判断保留人工边界。"),
    (20, check_remaining_20,
     "明确的统计稳定性和覆盖目标独立核验；比较偏好、实际调查证据及开放判断保留人工边界。"),
    (16, check_remaining_16,
     "明确的资源、信息与统计设计目标独立核验；偏好、未给证据和开放解释保留人工边界。"),
    (13, check_remaining_13,
     "13题保留人工参考依据；11道条件性选择题需学生明确自评，参考核验与作答评分分别记录。"),
)


def review_reports(questions, topics, records, auto_ids):
    """Validate each fixed inventory once, retaining the original report schema."""
    declared = {checker.PATH for size, checker, _ in REVIEWS if size != 532}
    actual = set((ROOT / "data").glob("answer_review_remaining_*.json"))
    if declared != actual:
        raise ValueError(f"Review registry differs from the files on disk: {sorted(declared ^ actual)}")
    for size, checker, note in REVIEWS:
        path = checker.REVIEW_PATH if size == 532 else checker.PATH
        review = json.loads(path.read_text(encoding="utf-8"))
        entries = review["entries"]
        if size == 532:
            issues = checker.review_errors(questions, review, topics)
        elif size == 455:
            issues = checker.review_errors(questions, review, records)
        else:
            issues = checker.review_errors(questions, review, records, topics)
        section = {"source": str(path.relative_to(ROOT)), "reviewed": len(entries)}
        if size == 532:
            section["scope"] = size
        else:
            section["outcomes"] = review["summary"]["outcomes"]
        if size != 455:
            section["scope_auto_verified"] = sum(entry["id"] in auto_ids for entry in entries)
        for field in ("self_reference_models", "self_assessed_choices"):
            if field in review["summary"]:
                section[field] = review["summary"][field]
        section["review_errors"] = issues
        section["note"] = note
        yield "current_review" if size == 532 else f"followup_{size}", section
