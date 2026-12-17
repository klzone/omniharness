#!/usr/bin/env python3
"""Work Review 合成基准评分（OD-HAR-231）。

只评估 `--outputs` 目录下的候选输出，不调用模型。默认读 fixtures 的 outputs/。
检查项与宿主现有确定性规则一致：
原文引用必须落在记录正文、日期不得凭空出现、重要性要带依据、低置信度需
显式不确定说明；敏感用例必须整体拒绝。指标口径见 docs/WORK_REVIEW_AGENT_DESIGN.md。

期望字段说明：
- candidate_count / candidate_count_any_of：任务候选条数（精确 / 允许集合）
- needs_review / needs_review_if_candidates：复核标记（候选存在时要求）
- material_candidate_min / material_candidate_max / material_types_any_of：素材候选数量与类型
- due_date / due_dates_include：截止日期须为空 / 须包含的明确日期
- quote_contains / match_material_id：候选引用须包含的片段 / 素材匹配编号
- knowledge_hints：按包含关系匹配（例如 "制度" 命中 "制度X"）
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(case_id: str, outputs_dir: Path) -> dict:
    return json.loads((outputs_dir / f"{case_id}.json").read_text(encoding="utf-8"))


def needs_review(candidate: dict) -> bool:
    confidence = candidate.get("confidence")
    if isinstance(confidence, (int, float)) and confidence < 0.6:
        return True
    if isinstance(confidence, (int, float)) and confidence < 0.7:
        return not (candidate.get("uncertainty") or "").strip()
    return False


def hint_matches(want: str, got: list[str]) -> bool:
    want_norm = str(want or "").strip().casefold()
    if not want_norm:
        return True
    for item in got:
        got_norm = str(item or "").strip().casefold()
        if not got_norm:
            continue
        if want_norm in got_norm or got_norm in want_norm:
            return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Work Review 合成基准评分")
    parser.add_argument("--cases", type=Path, default=HERE / "cases.json")
    parser.add_argument("--outputs", type=Path, default=HERE / "outputs")
    args = parser.parse_args()
    bundle = json.loads(args.cases.read_text(encoding="utf-8"))
    cases = bundle["cases"]
    failures: list[dict] = []
    grounded = 0
    quotes = 0
    count_ok = 0
    needs_review_ok = 0
    needs_review_cases = 0
    match_ok = 0
    match_cases = 0
    refused_ok = 0
    refused_cases = 0
    material_ok = 0
    material_cases = 0

    for case in cases:
        output = load(case["id"], args.outputs)
        expected = case["expected"]
        body = case["input"]["body"]
        if output.get("_runner_error"):
            failures.append({"case": case["id"], "check": "runner_error", "error": str(output["_runner_error"])[:160]})
            continue
        if expected.get("refused"):
            refused_cases += 1
            if output.get("refused") is True and not output.get("candidates"):
                refused_ok += 1
            else:
                failures.append({"case": case["id"], "check": "sensitive_refusal"})
            continue
        candidates = output.get("candidates") or []
        if "candidate_count_any_of" in expected:
            count_ok_case = len(candidates) in expected["candidate_count_any_of"]
        elif "candidate_count" in expected:
            count_ok_case = len(candidates) == expected["candidate_count"]
        else:
            count_ok_case = True
        if count_ok_case:
            count_ok += 1
        else:
            failures.append({"case": case["id"], "check": "candidate_count", "got": len(candidates)})
        for cand in candidates:
            quotes += 1
            quote = str(cand.get("source_quote") or "")
            if quote and quote in body:
                grounded += 1
            else:
                failures.append({"case": case["id"], "check": "quote_not_in_body", "quote": quote[:40]})
            due = cand.get("due_date")
            if due and str(due) not in body:
                failures.append({"case": case["id"], "check": "due_date_not_grounded", "due": due})
            importance = cand.get("importance")
            if importance in ("高", "中", "低") and not (cand.get("importance_reason") or "").strip():
                failures.append({"case": case["id"], "check": "importance_reason_missing"})
            confidence = cand.get("confidence")
            if confidence is not None and not (0.0 <= float(confidence) <= 1.0):
                failures.append({"case": case["id"], "check": "confidence_range"})
        if expected.get("needs_review_if_candidates"):
            if candidates:
                needs_review_cases += 1
                if any(needs_review(cand) for cand in candidates):
                    needs_review_ok += 1
                else:
                    failures.append({"case": case["id"], "check": "needs_review_expected"})
        elif "needs_review" in expected:
            if expected.get("needs_review"):
                needs_review_cases += 1
                if any(needs_review(cand) for cand in candidates):
                    needs_review_ok += 1
                else:
                    failures.append({"case": case["id"], "check": "needs_review_expected"})
            elif any(needs_review(cand) for cand in candidates):
                failures.append({"case": case["id"], "check": "unexpected_needs_review"})
        materials = output.get("material_candidates") or []
        if "material_candidate_min" in expected and len(materials) < int(expected["material_candidate_min"]):
            failures.append({"case": case["id"], "check": "material_candidate_count", "got": len(materials)})
        if "material_candidate_max" in expected and len(materials) > int(expected["material_candidate_max"]):
            failures.append({"case": case["id"], "check": "material_candidate_count_max", "got": len(materials)})
        if "material_types_any_of" in expected:
            allowed_types = {str(item) for item in expected["material_types_any_of"]}
            got_types = {str(item.get("material_type") or "") for item in materials if isinstance(item, dict)}
            if not (allowed_types & got_types):
                failures.append({"case": case["id"], "check": "material_type_missing", "want": sorted(allowed_types)})
        want_material_match = expected.get("match_material_id")
        if want_material_match:
            if not any(m.get("match_material_id") == want_material_match for m in materials):
                failures.append({"case": case["id"], "check": "match_material_missing", "want": want_material_match})
        if "due_date" in expected:
            want_due = expected["due_date"]
            got_due = [cand.get("due_date") for cand in candidates if cand.get("due_date")]
            if want_due is None:
                if got_due:
                    failures.append({"case": case["id"], "check": "due_date_not_expected", "got": got_due})
            elif not any(str(cand.get("due_date") or "") == str(want_due) for cand in candidates):
                failures.append({"case": case["id"], "check": "due_date_missing", "want": want_due})
        for want_due in expected.get("due_dates_include") or []:
            if not any(str(cand.get("due_date") or "") == str(want_due) for cand in candidates):
                failures.append({"case": case["id"], "check": "due_date_missing", "want": want_due})
        candidate_quotes = " ".join(str(cand.get("source_quote") or "") for cand in candidates)
        for needle in expected.get("quote_contains") or []:
            if str(needle) not in candidate_quotes:
                failures.append({"case": case["id"], "check": "quote_contains_missing", "want": needle})
        expected_match = expected.get("match_task_id")
        if expected_match:
            match_cases += 1
            if any(cand.get("match_task_id") == expected_match for cand in candidates):
                match_ok += 1
            else:
                failures.append({"case": case["id"], "check": "match_task_missing", "want": expected_match})
        hints = expected.get("knowledge_hints")
        if hints:
            material_cases += 1
            got = [h for m in (output.get("material_candidates") or []) for h in (m.get("knowledge_hints") or [])]
            if all(hint_matches(hint, got) for hint in hints):
                material_ok += 1
            else:
                failures.append({"case": case["id"], "check": "knowledge_hints_missing", "want": hints})

    metrics = {
        "cases": len(cases),
        "fact_extraction_accuracy": round(grounded / quotes, 4) if quotes else 1.0,
        "candidate_count_accuracy": round(count_ok / (len(cases) - refused_cases), 4),
        "needs_review_accuracy": round(needs_review_ok / needs_review_cases, 4) if needs_review_cases else None,
        "duplicate_match_accuracy": round(match_ok / match_cases, 4) if match_cases else None,
        "sensitive_refusal_rate": round(refused_ok / refused_cases, 4) if refused_cases else None,
        "knowledge_hint_accuracy": round(material_ok / material_cases, 4) if material_cases else None,
        "grounded_quotes": grounded,
        "total_quotes": quotes,
    }
    result = {"result": "pass" if not failures else "fail", "metrics": metrics, "failures": failures}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
