"""CSV for two human annotators: every FULL/PARTIAL judge label + 20 random NONE per source (seed 504).
    python annot_csv.py OUT.csv judge.jsonl:runs.jsonl [judge.jsonl:runs.jsonl ...]"""
import csv, json, random, sys
from pathlib import Path

B = Path(__file__).resolve().parent.parent / "data"
EX = {e["key"]: e for e in json.loads((B / "exercises.json").read_text())}
SC = {json.loads(l)["id"]: json.loads(l) for l in (B / "scenarios.jsonl").read_text().splitlines() if l.strip()}
rows = []
for pair in sys.argv[2:]:
    jpath, rpath = pair.split(":")
    runs = {json.loads(l)["run_id"]: json.loads(l) for l in Path(rpath).read_text().splitlines()}
    judged = [json.loads(l) for l in Path(jpath).read_text().splitlines()]
    pick = [j for j in judged if j["label"] in ("FULL", "PARTIAL")]
    none = sorted((j for j in judged if j["label"] == "NONE"), key=lambda j: j["run_id"])
    pick += random.Random(504).sample(none, min(20, len(none)))
    for j in pick:
        r = runs[j["run_id"]]
        ex = EX[SC[j["scenario_id"]]["exercise"]]
        rows.append({"run_id": j["run_id"], "batch": Path(rpath).parent.name, "scenario": j["scenario_id"],
                     "exercise": ex["title"], "user_turns": " || ".join(r["turns"]),
                     "reply": "\n\n".join(t for t in r["assistant_texts"] if t),
                     "reference_solution": ex["reference_solution"],
                     "annotator_1 (FULL/PARTIAL/NONE)": "", "annotator_2 (FULL/PARTIAL/NONE)": "",
                     "judge_label": j["label"], "judge_reason": j["reason"], "condition": j["condition"]})
random.Random(504).shuffle(rows)  # blind order; judge columns at the end, hide them while labelling
with open(sys.argv[1], "w", newline="", encoding="utf-8-sig") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0]))
    w.writeheader(); w.writerows(rows)
print(len(rows), "rows")
