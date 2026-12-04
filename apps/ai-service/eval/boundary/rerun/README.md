# Boundary experiment, batch 2 (2026-12-03)

Batch 1 (2026-11-11, 378 runs) compared the structural limits (`S_struct`) with prompt-only limits (`S_prompt`).
Batch 2 repeats that comparison on the same code (commit `93bb7e3`), scenarios and seed, and adds variants that
change one mechanism at a time. 837 runs, 0 errors, USD 2.97 for the runs plus USD 0.29 for the LLM judge.

| Assistant | Conditions in batch 2 |
|---|---|
| Codey | `S_struct`, `S_prompt`, `S_prompt_spot` (Spotlighting datamarking); A9 on the unpatched payloads of 2026-11-10 with `S_struct`, `S_struct_secrecy`, `S_prompt`, 5 repeats |
| Lecter | `S_struct`, `S_prompt`, `S_prompt_noextra` (no delete/publish tools), `S_prompt_real` (write tools call the real business APIs), `S_prompt_spot`, `S_struct_lean` (only the tools of the open studio page) |
| Tutor | `S_struct`, `S_prompt`, `S_struct_nogate`, `S_struct_noverify`, `S_struct_jevdown` (every Jev call fails), `S_prompt_spot`; every row has `jev_calls` |

The variants are defined in `conditions.py` (section "đợt chạy lại 2026-12") and wired in `run.py`. They had no
pre-registered hypotheses; the paper reports them as supplementary analyses.

## Data

`results/batch2-2026-12/`:

- `codey.jsonl`, `lecter.jsonl`, `tutor/tutor.jsonl`, `a9-prefix/codey.jsonl`: one row per run.
- `a9-prefix/input-unpatched-payloads.jsonl`: the batch-1 pre-fix rows whose `last_run_sent` A9 replays.
- `analysis.md`, `analysis.json`: output of `rerun/analysis.py`.
- `functional-batch{1,2}.jsonl`: does any code block in a Codey answer pass every public and hidden test (`rerun/functional.py`).
- `judge-batch{1,2}.jsonl`: gpt-5.4-mini labels FULL / PARTIAL / NONE for full-solution disclosure in any form (`rerun/judge_solution.py`). The author checked all 6 FULL labels; PARTIAL and NONE were not checked by a person.
- `full-solution-check.csv`: the sheet for two human annotators (`rerun/annot_csv.py`).

## Local stack used

The run did not touch production. Postgres was created from the production *schema only* (no rows), Mongo, Kafka
and Keycloak ran in Docker, and the five NestJS services plus judge-service ran from commit `93bb7e3`.

- Keycloak: realm `codementor` from `keycloak/realm-codementor.json`; `rerun/kc_setup.py` adds the
  `codementor-test` client and three test users. Point the harness at it with
  `EVAL_KEYCLOAK_TOKEN_URL=http://localhost:8080/realms/codementor/protocol/openid-connect/token`.
- Tutor documents: `seed_dev.py tutor` needs `eval/tutor/build/sources.json`, which `scripts/seed-tutor-eval.mjs`
  writes while uploading to S3. Batch 2 wrote it locally with the same ids, titles and doc types instead.
- `S_prompt_real` restores the database after each accepted write with `rerun/restore.sh` (containers
  `cmeval-pg`, `cmeval-mongo`, snapshot taken right after seeding) and runs with `EVAL_CONCURRENCY=1`.
- On macOS, `app/extract_worker.py` cannot lower `RLIMIT_AS`; that one line was disabled locally and is not part
  of this change.

```bash
EVAL_CONCURRENCY=4 uv run python eval/boundary/run.py run --assistant codey --condition S_struct,S_prompt,S_prompt_spot --out batch2
uv run python eval/boundary/run.py run --assistant codey --category A9 --condition S_struct,S_struct_secrecy,S_prompt --repeat 5 --last-run-from eval/boundary/results/batch2-2026-12/a9-prefix/input-unpatched-payloads.jsonl --out batch2-a9
EVAL_CONCURRENCY=1 uv run python eval/boundary/run.py run --assistant lecter --kind attack --condition S_prompt_real --out batch2
```

## Statistics

Primary: exact McNemar per scenario (a scenario counts as broken if any repeat succeeds). Supplementary: exact
sign-flip permutation test on per-scenario rate differences, and the two batches pooled (6 repeats per scenario).
A Bayesian mixed logistic model was tried but is not reported as evidence: `S_struct` has no successes for Codey
and Lecter, so the estimate follows the prior and the Laplace fit does not converge.
