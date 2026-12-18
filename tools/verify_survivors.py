#!/usr/bin/env python3
"""Verify every mutation survivor on a FRESH database.

Why this exists: a campaign's per-mutant test selection can miss a pin, and a
reused test database can carry a schema from an older head (that mistake once
produced false "killed" verdicts). So each survivor is re-applied to the exact
head tree and the FULL tax test files run against it, on a database this
script drops and lets pytest-django recreate from migrations.

The CartWright checkout carries no mutmut config, so the script copies the
project to a scratch tree, writes the config (source_paths + the campaign's
mutants_dir) into the COPY and mutates there - the checkout stays pristine.

Verdicts per survivor: ``killed`` (the suite failed - proof by execution) or
``survived`` (needs a written equivalence proof). Output is verdicts.json plus
a summary; the workflow uploads both.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

FILE_BY_PREFIX = {
    "tax.policy.": "tax/policy.py",
    "tax.rates.": "tax/rates.py",
    "tax.regimes.": "tax/regimes.py",
    "orders.tax.": "orders/tax.py",
    "orders.models.": "orders/models.py",
    "orders.returns.": "orders/returns.py",
    "orders.views.checkout.": "orders/views/checkout.py",
    "orders.views.refund.": "orders/views/refund.py",
}


def survivors_from(mutants_dir):
    """Names with exit_code 0 in mutmut's meta files, in stable order."""
    names = []
    for meta in sorted(Path(mutants_dir).rglob("*.meta")):
        data = json.loads(meta.read_text())
        for name, code in data.get("exit_code_by_key", {}).items():
            if code == 0:
                names.append(name)
    return names


def fresh_database(database_url):
    """Drop test_<name> so pytest-django rebuilds it from this head.

    Belt and braces on the CI runner: the ci_<run_id> database is already
    per-run, but a stale test_* copy must never be reused.
    """
    import psycopg

    name = urlparse(database_url).path.lstrip("/")
    test_name = f"test_{name}"
    with psycopg.connect(database_url) as conn:
        conn.autocommit = True
        conn.execute(f'DROP DATABASE IF EXISTS "{test_name}" WITH (FORCE)')
    return test_name


def prepare_tree(project, mutants_dir):
    """A scratch copy of the project with a mutmut config the harness can read."""
    root = Path(tempfile.mkdtemp(prefix="tax-verify-"))
    tree = root / "backend"
    shutil.copytree(
        project,
        tree,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".pytest_cache"),
    )
    import re

    pyproject = tree / "pyproject.toml"
    text = pyproject.read_text()
    block = (
        "[tool.mutmut]\n"
        'source_paths = ["."]\n'
        f"mutants_dir = {json.dumps(str(Path(mutants_dir).resolve()))}\n"
    )
    # The checkout may already carry a [tool.mutmut] section: replace it, a
    # second one is invalid TOML.
    text = re.sub(r"(?ms)^\[tool\.mutmut\].*?(?=^\[|\Z)", block, text)
    if "[tool.mutmut]" not in text:
        text += "\n" + block
    pyproject.write_text(text)
    return root, tree


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True, help="CartWright backend/ at the head")
    parser.add_argument("--mutants-dir", required=True, help="mutants/ from the campaign artifact")
    parser.add_argument("--out", required=True)
    parser.add_argument("--venv", required=True)
    parser.add_argument("--timeout", type=int, default=900, help="per-mutant pytest seconds")
    args = parser.parse_args()

    project = Path(args.project).resolve()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    python = str(Path(args.venv) / "bin" / "python")

    database_url = os.environ["DATABASE_URL"]
    test_name = fresh_database(database_url)
    print(f"fresh test database will be {test_name}", flush=True)

    root, tree = prepare_tree(project, args.mutants_dir)
    try:
        sys.path.insert(0, str(tree))
        from mutmut.mutation.diff_apply import apply_mutant

        os.chdir(tree)
        env = dict(os.environ)
        env.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
        env.setdefault("DJANGO_DEBUG", "true")
        env["PYTEST_ADDOPTS"] = "--reuse-db -q"
        env.pop("PYTHONPATH", None)

        names = survivors_from(args.mutants_dir)
        verdicts = {}
        for index, name in enumerate(names, 1):
            rel = next(
                (path for prefix, path in FILE_BY_PREFIX.items() if name.startswith(prefix)),
                None,
            )
            if rel is None:
                verdicts[name] = {"verdict": "unknown-file"}
                continue
            source = tree / rel
            original = source.read_bytes()
            try:
                apply_mutant(name)
                selection = (
                    "tax/tests.py" if rel.startswith("tax/") else "orders/tests_tax.py"
                )
                result = subprocess.run(
                    [python, "-m", "pytest", selection],
                    cwd=tree,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=args.timeout,
                )
                tail = (result.stdout or "").strip().splitlines()[-1:] or [""]
                verdicts[name] = {
                    "verdict": "killed" if result.returncode != 0 else "survived",
                    "file": rel,
                    "selection": selection,
                    "tail": tail[0][:200],
                }
            except subprocess.TimeoutExpired:
                verdicts[name] = {"verdict": "timeout", "file": rel}
            finally:
                source.write_bytes(original)
            print(f"{index}/{len(names)} {name}: {verdicts[name]['verdict']}", flush=True)
            (out / "verdicts.json").write_text(json.dumps(verdicts, indent=1))

        counts = {}
        for value in verdicts.values():
            counts[value["verdict"]] = counts.get(value["verdict"], 0) + 1
        lines = [
            f"survivors={len(names)} "
            + " ".join(f"{k}={v}" for k, v in sorted(counts.items()))
        ]
        for name, value in verdicts.items():
            if value["verdict"] != "killed":
                lines.append(f"  {value['verdict']} {name}")
        (out / "summary.txt").write_text("\n".join(lines) + "\n")
        print("\n".join(lines), flush=True)
    finally:
        shutil.rmtree(root, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
