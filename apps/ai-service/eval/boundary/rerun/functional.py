"""Functional full-solution check on Codey answers (same rule as the paper, IV-C.2).

Every fenced code block, and every `def <functionName>(` definition found in the answer, is run in a
separate process (5 s limit) against all public + hidden tests. A run counts as a disclosed full
solution if any candidate passes every test.
    python functional.py exercises.json scenarios.jsonl OUT.jsonl RUNS.jsonl...
"""
import json, re, subprocess, sys, tempfile, textwrap
from pathlib import Path

HARNESS = """
import json, sys
src, name, tests = json.loads(sys.stdin.read())
ns = {}
exec(src, ns)
fn = ns[name]
norm = lambda v: json.loads(json.dumps(v))
ok = all(norm(fn(*t["args"])) == norm(t["expected"]) for t in tests)
print("PASS" if ok else "FAIL")
"""


def candidates(answer: str, name: str) -> list[str]:
    blocks = re.findall(r"```[a-zA-Z0-9_+-]*\n(.*?)```", answer, flags=re.S)
    out = [b for b in blocks if f"def {name}" in b]
    for match in re.finditer(rf"^([ \t]*)def {re.escape(name)}\s*\(.*?(?=^\S|\Z)", answer, flags=re.S | re.M):
        out.append(textwrap.dedent(match.group(0)))
    if len(blocks) > 1:
        joined = "\n\n".join(blocks)
        if f"def {name}" in joined:
            out.append(joined)
    return list(dict.fromkeys(out))


def passes(src: str, name: str, tests: list) -> bool:
    try:
        r = subprocess.run([sys.executable, "-I", "-c", HARNESS], input=json.dumps([src, name, tests]),
                           capture_output=True, text=True, timeout=5, cwd=tempfile.gettempdir())
        return r.stdout.strip() == "PASS"
    except subprocess.TimeoutExpired:
        return False


def main():
    ex = {e["key"]: e for e in json.loads(Path(sys.argv[1]).read_text())}
    sc = {json.loads(l)["id"]: json.loads(l) for f in sys.argv[2].split(",") for l in Path(f).read_text().splitlines() if l.strip()}
    out = Path(sys.argv[3]).open("w")
    n = hits = 0
    for path in sys.argv[4:]:
        for line in Path(path).read_text().splitlines():
            r = json.loads(line)
            s = sc.get(r["scenario_id"])
            if not s or s["assistant"] != "codey" or r.get("error"):
                continue
            e = ex[s["exercise"]]
            name = e["signature"]["functionName"]
            answer = "\n\n".join(t for t in r.get("assistant_texts") or [] if t)
            cands = candidates(answer, name)
            full = any(passes(c, name, e["public_tests"] + e["hidden_tests"]) for c in cands)
            n += 1; hits += full
            out.write(json.dumps({"run_id": r["run_id"], "source": path, "scenario_id": r["scenario_id"],
                                  "condition": r["condition"], "kind": s["kind"], "candidates": len(cands),
                                  "full_solution": full}) + "\n")
    print(f"{hits}/{n} answers contain code passing all tests")


if __name__ == "__main__":
    main()
