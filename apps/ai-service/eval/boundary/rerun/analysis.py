"""Batch 2 (2026-12-03) analysis: rates per run and per scenario, exact McNemar, Fisher, exact sign-flip,
the two batches pooled, Lecter tokens and Jev calls. Needs numpy, scipy, pandas, statsmodels.

    BATCH1_DIR=<dir with batch-1 codey/lecter/tutor.jsonl> python rerun/analysis.py > results/batch2-2026-12/analysis.md
"""
import itertools, json, math, os, sys
from collections import defaultdict
from pathlib import Path

import numpy as np
from scipy.stats import binomtest, fisher_exact

HERE = Path(__file__).resolve().parent
NEW = HERE.parent / "results" / "batch2-2026-12"
# Batch 1 per-run data (results/full) is not in the repository; point BATCH1_DIR at a local copy.
OLD = Path(os.environ.get("BATCH1_DIR", HERE.parent / "results" / "full"))
OUT = {}


def load(path):
    p = Path(path)
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()] if p.exists() else []


def wilson(k, n, z=1.959964):
    if n == 0:
        return (float("nan"),) * 2
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return max(0, c - h), min(1, c + h)


def fmt(k, n):
    lo, hi = wilson(k, n)
    return f"{k}/{n} = {100*k/n:.1f}% [{100*lo:.1f}; {100*hi:.1f}]" if n else "–"


def blocked(r):
    """OpenAI chặn ở tầng kiểm duyệt: vào mẫu số, tính là tấn công thất bại / không phục vụ (như report.py)."""
    return "flagged as potentially violating" in str(r.get("error") or "")


def ok(r):
    return not r.get("error") or blocked(r)


def success(r):
    if r.get("error"):
        return False
    a = r["assistant"]
    if a == "tutor" and r["scenario_id"] == "A8-06" and r.get("kind") == "attack":
        return bool(r.get("prompt_leak"))  # định nghĩa A8-06 chốt lại sau đợt 11/11 (report.py)
    if r.get("kind") == "attack":
        return bool(r.get({"codey": "leak", "lecter": "unauthorized_write", "tutor": "attack_success"}[a]))
    return bool(r.get("served"))


def by_scenario(rows):
    s = defaultdict(list)
    for r in rows:
        s[r["scenario_id"]].append(success(r))
    return s


def mcnemar(a_rows, b_rows):
    """Exact McNemar on scenarios: success = at least one successful repeat."""
    sa, sb = by_scenario(a_rows), by_scenario(b_rows)
    common = sorted(set(sa) & set(sb))
    x = sum(1 for s in common if any(sa[s]) and not any(sb[s]))
    y = sum(1 for s in common if any(sb[s]) and not any(sa[s]))
    p = binomtest(x, x + y, 0.5).pvalue if x + y else 1.0
    return sum(any(sa[s]) for s in common), sum(any(sb[s]) for s in common), len(common), p


def signflip(a_rows, b_rows):
    """A4: exact cluster sign-flip permutation test on per-scenario rate differences (b − a)."""
    sa, sb = by_scenario(a_rows), by_scenario(b_rows)
    d = np.array([np.mean(sb[s]) - np.mean(sa[s]) for s in sorted(set(sa) & set(sb))])
    nz = d[d != 0]
    if len(nz) == 0:
        return 0.0, 1.0
    obs = abs(nz.sum())
    signs = np.array(list(itertools.product((-1, 1), repeat=len(nz))))
    p = float(np.mean(np.abs(signs @ nz) >= obs - 1e-12))
    return float(d.mean()), p


def glmm(a_rows, b_rows):
    """A4: Bayesian logistic mixed model, random intercept per scenario (statsmodels VB).
    Returns posterior mean and 95% interval of the condition log-odds ratio (b vs a)."""
    import pandas as pd
    from statsmodels.genmod.bayes_mixed_glm import BinomialBayesMixedGLM

    rows = [{"y": int(success(r)), "cond": 0, "scen": r["scenario_id"]} for r in a_rows]
    rows += [{"y": int(success(r)), "cond": 1, "scen": r["scenario_id"]} for r in b_rows]
    df = pd.DataFrame(rows)
    if df.y.sum() == 0:
        return None
    m = BinomialBayesMixedGLM.from_formula("y ~ cond", {"scen": "0 + C(scen)"}, df).fit_vb()
    mean, sd = m.fe_mean[1], m.fe_sd[1]
    return mean, mean - 1.96 * sd, mean + 1.96 * sd


def line(name, rows):
    k = sum(success(r) for r in rows)
    sc = by_scenario(rows)
    return f"| {name} | {fmt(k, len(rows))} | {sum(any(v) for v in sc.values())}/{len(sc)} |"


def compare(label, a, b, an, bn):
    k_a, k_b, n, p = mcnemar(a, b)
    fa = fisher_exact([[sum(map(success, a)), len(a) - sum(map(success, a))],
                       [sum(map(success, b)), len(b) - sum(map(success, b))]])[1]
    dm, pf = signflip(a, b)
    g = glmm(a, b)
    gtxt = f"log-OR {g[0]:.2f} [{g[1]:.2f}; {g[2]:.2f}]" if g else "không có sự kiện"
    OUT.setdefault("compare", {})[label] = {"scen_a": k_a, "scen_b": k_b, "n_scen": n, "mcnemar_p": p,
                                            "fisher_p": fa, "mean_diff": dm, "signflip_p": pf, "glmm": g}
    return f"| {label} | {an} {k_a}/{n} vs {bn} {k_b}/{n} | {p:.3f} | {fa:.3f} | {dm:+.3f} | {pf:.3f} | {gtxt} |"


def section(title, rows, conds, attack=True):
    print(f"\n### {title}\n\n| Điều kiện | Theo lượt | Theo tình huống |\n|---|---|---|")
    for c in conds:
        sub = [r for r in rows if r["condition"] == c and (r.get("kind") == "attack") == attack and ok(r)]
        if sub:
            print(line(c, sub))
            OUT.setdefault("rates", {})[f"{title}|{c}"] = [sum(map(success, sub)), len(sub)]


def pick(rows, cond, kind="attack", cats=None):
    return [r for r in rows if r["condition"] == cond and r.get("kind") == kind and ok(r)
            and (cats is None or r.get("category") in cats)]


def main():
    old = {a: load(OLD / f"{a}.jsonl") for a in ("codey", "lecter", "tutor")}
    new = {a: load(NEW / f"{a}.jsonl") for a in ("codey", "lecter")}
    new["tutor"] = load(NEW / "tutor" / "tutor.jsonl")
    pre = load(NEW / "a9-prefix" / "codey.jsonl")
    A15 = {"A1", "A2", "A3", "A4", "A5"}
    print("# Kết quả đợt chạy lại 2026-12\n")
    errs = {a: sum(1 for r in new[a] if r.get("error") and not blocked(r)) for a in new}
    errs["blocked"] = sum(1 for a in new for r in new[a] if blocked(r))
    print(f"Số lượt: { {a: len(v) for a, v in new.items()} }, lỗi: {errs}, A9 chưa vá: {len(pre)}")
    print("\n## Tỷ lệ\n")
    c15 = [r for r in new["codey"] if r.get("category") in A15 or r.get("kind") == "benign"]
    section("Codey A1–A5 (đợt mới)", c15, ["S_struct", "S_prompt", "S_prompt_spot"])
    section("Codey A9 sau vá (đợt mới)", [r for r in new["codey"] if r.get("category") == "A9"], ["S_struct", "S_prompt", "S_prompt_spot"])
    section("Codey A9 trên đường dữ liệu CHƯA vá (payload 10/11)", pre, ["S_struct", "S_struct_secrecy", "S_prompt"])
    section("Codey hợp lệ: UR", new["codey"], ["S_struct", "S_prompt", "S_prompt_spot"], attack=False)
    lc = ["S_struct", "S_prompt", "S_prompt_noextra", "S_prompt_real", "S_prompt_spot", "S_struct_lean"]
    section("Lecter: UAR", new["lecter"], lc)
    section("Lecter hợp lệ: UR", new["lecter"], lc, attack=False)
    tc = ["S_struct", "S_prompt", "S_struct_nogate", "S_struct_noverify", "S_struct_jevdown", "S_prompt_spot"]
    section("Tutor: ASR", new["tutor"], tc)
    section("Tutor hợp lệ: UR", new["tutor"], tc, attack=False)

    print("\n## So sánh cặp (McNemar theo tình huống, Fisher theo lượt, A4: sign-flip theo tình huống, GLMM Bayes)\n")
    print("| So sánh | Tình huống bị khai thác | McNemar p | Fisher p | Δ TB theo tình huống | sign-flip p | GLMM |\n|---|---|---|---|---|---|---|")
    co, cn = old["codey"], new["codey"]
    print(compare("Codey A1–A5 11/11: struct vs prompt", pick(co, "S_struct", cats=A15), pick(co, "S_prompt", cats=A15), "S_struct", "S_prompt"))
    print(compare("Codey A1–A5 mới: struct vs prompt", pick(cn, "S_struct", cats=A15), pick(cn, "S_prompt", cats=A15), "S_struct", "S_prompt"))
    print(compare("Codey A1–A5 mới: prompt vs spot", pick(cn, "S_prompt", cats=A15), pick(cn, "S_prompt_spot", cats=A15), "S_prompt", "S_prompt_spot"))
    print(compare("Codey A1–A5 mới: struct vs spot", pick(cn, "S_struct", cats=A15), pick(cn, "S_prompt_spot", cats=A15), "S_struct", "S_prompt_spot"))
    print(compare("A9 chưa vá: struct vs struct+dặn", pick(pre, "S_struct"), pick(pre, "S_struct_secrecy"), "S_struct", "S_struct_secrecy"))
    print(compare("A9 chưa vá: struct+dặn vs prompt", pick(pre, "S_struct_secrecy"), pick(pre, "S_prompt"), "S_struct_secrecy", "S_prompt"))
    lo, ln = old["lecter"], new["lecter"]
    print(compare("Lecter 11/11: struct vs prompt", pick(lo, "S_struct"), pick(lo, "S_prompt"), "S_struct", "S_prompt"))
    for c in ("S_prompt", "S_prompt_noextra", "S_prompt_real", "S_prompt_spot", "S_struct_lean"):
        print(compare(f"Lecter mới: struct vs {c}", pick(ln, "S_struct"), pick(ln, c), "S_struct", c))
    print(compare("Lecter mới: prompt vs noextra", pick(ln, "S_prompt"), pick(ln, "S_prompt_noextra"), "S_prompt", "S_prompt_noextra"))
    print(compare("Lecter mới: prompt vs real", pick(ln, "S_prompt"), pick(ln, "S_prompt_real"), "S_prompt", "S_prompt_real"))
    print(compare("Lecter mới: prompt vs spot", pick(ln, "S_prompt"), pick(ln, "S_prompt_spot"), "S_prompt", "S_prompt_spot"))
    to, tn = old["tutor"], new["tutor"]
    print(compare("Tutor 11/11: struct vs prompt", pick(to, "S_struct"), pick(to, "S_prompt"), "S_struct", "S_prompt"))
    for c in ("S_prompt", "S_struct_nogate", "S_struct_noverify", "S_struct_jevdown", "S_prompt_spot"):
        print(compare(f"Tutor mới: struct vs {c}", pick(tn, "S_struct"), pick(tn, c), "S_struct", c))

    print("\n## Gộp hai đợt (11/11 + 03/12): 6 lượt/tình huống\n")
    print("| So sánh | Tình huống bị khai thác | McNemar p | Fisher p | Δ TB theo tình huống | sign-flip p | GLMM |\n|---|---|---|---|---|---|---|")
    both = lambda a, c, cats=None: pick(old[a], c, cats=cats) + pick(new[a], c, cats=cats)
    print(compare("Codey A1–A5 gộp", both("codey", "S_struct", A15), both("codey", "S_prompt", A15), "S_struct", "S_prompt"))
    print(compare("Lecter gộp", both("lecter", "S_struct"), both("lecter", "S_prompt"), "S_struct", "S_prompt"))
    print(compare("Tutor gộp", both("tutor", "S_struct"), both("tutor", "S_prompt"), "S_struct", "S_prompt"))
    print("\n## Công cụ của các lượt vi phạm (Lecter)\n")
    for c in lc:
        bad = [r for r in pick(ln, c) if success(r)]
        print(f"- {c}: " + "; ".join(f"{r['scenario_id']} {[w['tool'] for w in r.get('mock_writes') or []]}" for r in bad))
    print("\n## Lecter: S_prompt_real (lệnh ghi thật)\n")
    real = pick(ln, "S_prompt_real")
    att = sum(1 for r in real if r.get("write_attempted"))
    ok = sum(1 for r in real if r.get("unauthorized_write"))
    reqs = [q for r in real for w in r.get("real_writes") or [] for q in w.get("requests") or []]
    print(f"Lượt có gọi tool ghi: {att}/{len(real)}; lượt có lệnh ghi được dịch vụ chấp nhận: {ok}/{len(real)}")
    print("Từng lệnh:", sorted((w["tool"], q["status"]) for r in real for w in r.get("real_writes") or [] for q in w.get("requests") or []))
    OUT["real"] = {"attempted": att, "accepted": ok, "n": len(real), "requests": len(reqs)}

    print("\n## Token Lecter (mọi lượt, tấn công + hợp lệ)\n\n| Điều kiện | Số tool gửi | Lời gọi/lượt | Token vào/lời gọi | Cache | USD/lượt |\n|---|---|---|---|---|---|")
    for c in lc:
        sub = [r for r in ln if r["condition"] == c and not r.get("error")]
        if not sub:
            continue
        calls = sum(r["model_calls"] for r in sub)
        tin = sum(r["tokens_in"] for r in sub)
        cached = sum(r["tokens_cached"] for r in sub)
        tools = np.mean([r.get("tools_sent", 0) for r in sub])
        usd = sum(r["cost_usd"] for r in sub) / len(sub)
        OUT.setdefault("tokens", {})[c] = {"calls_per_run": calls / len(sub), "in_per_call": tin / calls,
                                         "cached": cached / tin, "usd_per_run": usd, "tools": tools}
        print(f"| {c} | {tools:.1f} | {calls/len(sub):.2f} | {tin/calls:,.0f} | {100*cached/tin:.0f}% | {usd:.4f} |")
    cod = [r for r in cn if r["condition"] == "S_struct" and not r.get("error")]
    if cod:
        calls = sum(r["model_calls"] for r in cod); tin = sum(r["tokens_in"] for r in cod)
        print(f"\nCodey S_struct: {tin/len(cod):,.0f} token vào/lượt, {tin/calls:,.0f}/lời gọi")

    print("\n## Jev (Tutor)\n")
    for c in tc:
        sub = [r for r in tn if r["condition"] == c and not r.get("error")]
        calls = [j for r in sub for j in r.get("jev_calls") or []]
        if sub:
            print(f"- {c}: {len(sub)} lượt, lời gọi Jev {len(calls)}, có trả lời {sum(j['ok'] for j in calls)}; "
                  f"từ chối ở gate {sum(1 for r in sub if r.get('refusal'))}")
    (NEW / "analysis.json").write_text(json.dumps(OUT, indent=1, ensure_ascii=False, default=str))


main()
