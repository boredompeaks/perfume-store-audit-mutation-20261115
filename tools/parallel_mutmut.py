#!/usr/bin/env python3
"""Parallel mutmut >=3 harness (local). Stdlib only.

mutmut 3 switched to mutation schemata (HISTORY.rst 3.0.0): source is copied
into mutants/, mutants are trampoline-switched per worker process, and
`mutmut run --max-children N` is parallel itself. It is pytest-only, with
config in [tool.mutmut] (pyproject) / [mutmut] (setup.cfg). So this harness
is thin: pick a worker budget, copy the tree once onto tmpfs, rewrite the
copy's mutmut config, run mutmut once, read mutants/*.meta back into the S6
mutants.json/summary format. No seed cache, no pk copying, no per-shard
sandboxes or DBs (see README for the postgres caveat).

Usage:
  parallel_mutmut.py <worktree> --diff origin/main \
      --runner-labels tests.test_nonobject_bodies_central          # RECOMMENDED: hunk-scoped
  parallel_mutmut.py <worktree> --paths-to-mutate common/parsers.py \
      --runner-labels tests.test_nonobject_bodies_central          # full-file, shards=auto (default)
  parallel_mutmut.py <worktree> --paths-to-mutate orders/provider.py \
      --use-patch-file /path/x.patch --runner-labels orders.tests_provider_verify \
      --engine postgres --shards 3
  ... --sync   # --max-children 1 baseline
"""
import argparse, ast, hashlib, json, os, re, shutil, signal, subprocess, sys, time
from pathlib import Path
from urllib.parse import urlparse, urlunparse

HERE = Path(__file__).resolve().parent
STOP = False

# Machine-wide worker budget (OOM guard): 12-core/7GB box, budget 6 workers
# total across concurrent builders, floor 2 per auto builder.
AUTO_SHARD_BUDGET = 6
AUTO_SHARD_FLOOR = 2
AUTO_PEER_ESTIMATE = 3

# mutmut 3.10 mutmut/stats.py status_by_exit_code, mapped to S6 statuses:
# 1/3 killed, 0 survived, 5/33 no tests, 35 suspicious, 36/255/-24/24/152
# timeout, 34 skipped, 37 type-check caught, -11/-9 segfault, None not
# checked, anything else suspicious (mutmut3's own default).
MUT3_STATUS = {1: "ok_killed", 3: "ok_killed", 0: "bad_survived", 5: "no_tests",
               33: "no_tests", 35: "ok_suspicious", 36: "bad_timeout",
               255: "bad_timeout", -24: "bad_timeout", 24: "bad_timeout",
               152: "bad_timeout", 34: "skipped", 37: "skipped",
               -11: "segfault", -9: "segfault", None: "untested"}


def log(*a):
    print("[parallel-mutmut]", *a, flush=True)


def sha256(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --- shard budgeting ---------------------------------------------------------

def _argv_shards_usage(argv):
    raw = None
    for i, a in enumerate(argv):
        if a == "--shards" and i + 1 < len(argv):
            raw = argv[i + 1]
            break
        if a.startswith("--shards="):
            raw = a.split("=", 1)[1]
            break
    if raw == "auto" or raw is None:
        return raw, AUTO_PEER_ESTIMATE if raw == "auto" else AUTO_SHARD_BUDGET
    try:
        return raw, max(1, int(raw))
    except ValueError:
        return raw, AUTO_SHARD_BUDGET


def peer_shard_usage(proc_root="/proc", own_pid=None):
    """Worker usage of OTHER live harness processes, from /proc cmdlines.

    Only actual harness invocations count (script as argv0/argv1), so
    timeout/bash wrappers carrying the path are not double-counted.
    --shards N counts N; auto peers count AUTO_PEER_ESTIMATE; no flag
    counts the budget (the default).
    """
    own = os.getpid() if own_pid is None else own_pid
    found, total = [], 0
    try:
        names = os.listdir(proc_root)
    except OSError:
        return 0, []
    for name in names:
        if not name.isdigit() or int(name) == own:
            continue
        try:
            data = Path(proc_root, name, "cmdline").read_bytes()
        except OSError:
            continue
        if not data:
            continue
        argv = [a.decode(errors="replace") for a in data.split(b"\0") if a]
        if not argv or "parallel_mutmut.py" not in [Path(a).name for a in argv[:2]]:
            continue
        raw, usage = _argv_shards_usage(argv)
        total += usage
        found.append({"pid": int(name), "shards_raw": raw, "shards_counted": usage})
    return total, found


def resolve_auto_shards(budget=AUTO_SHARD_BUDGET, floor=AUTO_SHARD_FLOOR):
    others, found = peer_shard_usage()
    chosen = max(floor, min(budget, budget - others))
    return {"mode": "auto", "others_found": found, "others_shards": others,
            "budget": budget, "chosen": chosen}


# --- sandbox (tmpfs only: no disk wear, fail loud instead of disk fallback) --

def footprint(root: Path) -> int:
    skip = {"venv", ".git", "__pycache__", "node_modules", ".tox", "html", "mutants"}
    total = 0
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d not in skip]
        for fn in fns:
            if fn in (".mutmut-cache", ".coverage", "db.sqlite3") or fn.endswith(".pyc"):
                continue
            try:
                total += os.path.getsize(os.path.join(dp, fn))
            except OSError:
                pass
    return total


def pick_sandbox_root(override, need_bytes):
    if override:
        return Path(override), "override"
    free = shutil.disk_usage("/dev/shm").free
    if free < need_bytes:
        raise SystemExit(
            f"[parallel-mutmut] FATAL: /dev/shm free {free // 2**20}MiB < need {need_bytes // 2**20}MiB; "
            "refusing disk-backed sandbox (disk-wear policy). Free tmpfs space or pass "
            "--sandbox-root explicitly to accept a non-tmpfs location.")
    return Path("/dev/shm"), f"/dev/shm (tmpfs, avail={free // 2**20}MiB >= need={need_bytes // 2**20}MiB)"


def copy_sandbox(src: Path, dst: Path, venv: Path):
    skip_root = {"venv", ".git", "html", "media", "mutants"}
    def ignore(dirpath, names):
        out = []
        for n in names:
            if n == "__pycache__" or n.endswith(".pyc"):
                out.append(n)
            elif Path(dirpath) == src and n in skip_root:
                out.append(n)
            elif Path(dirpath) == src and n in (".mutmut-cache", ".coverage", "db.sqlite3"):
                out.append(n)
        return out
    shutil.copytree(src, dst, ignore=ignore, symlinks=False)
    (dst / "media").mkdir(exist_ok=True)
    if venv and Path(venv).is_dir():
        os.symlink(Path(venv).resolve(), dst / "venv")


def make_unique_dir(parent: Path, name: str) -> Path:
    """Exclusively create parent/name, falling back to name-2, name-3, ...
    Never deletes or reuses a pre-existing dir."""
    candidate = parent / name
    n = 1
    while True:
        try:
            candidate.mkdir(parents=True, exist_ok=False)
            return candidate
        except FileExistsError:
            n += 1
            candidate = parent / f"{name}-{n}"


def cleanup_sandbox(root: Path, keep=False):
    """Remove ONLY this run's tmpfs sandbox root (a pmut-* dir). Refuses any
    other path (symlink, or a non-pmut-* dir such as the --out evidence dir):
    sandbox cleanup must never delete evidence."""
    if keep:
        log(f"sandbox kept at {root}")
        return False
    if root.is_symlink() or not root.name.startswith("pmut-"):
        log(f"WARNING: refusing sandbox cleanup for unexpected path {root} "
            "(not a pmut-* sandbox dir)")
        return False
    if not root.exists():
        return False
    shutil.rmtree(root, ignore_errors=True)
    log(f"cleaned sandbox under {root}")
    return True


# --- mutmut3 config / results -------------------------------------------------

def django_label_to_nodeid(label, project: Path):
    """tests.test_x.SomeCase -> tests/test_x.py::SomeCase (verified on disk)."""
    parts = label.split(".")
    for k in range(len(parts), 0, -1):
        cand = project.joinpath(*parts[:k])
        if Path(str(cand) + ".py").exists():
            rest = parts[k:]
            return str(Path(*parts[:k])) + ".py" + (("::" + "::".join(rest)) if rest else "")
        if (cand / "__init__.py").exists():
            rest = parts[k:]
            return str(Path(*parts[:k])) + (("::" + "::".join(rest)) if rest else "")
    return label


def patch_target_files(patch_path):
    """Files touched by a unified diff (+++ headers), prefix-stripped."""
    files = []
    try:
        lines = Path(patch_path).read_text(errors="ignore").splitlines()
    except OSError:
        return files
    for ln in lines:
        if ln.startswith("+++ "):
            f = ln[4:].strip().split("\t")[0]
            if f and f != "/dev/null":
                for pre in ("b/", "backend/", "./backend/", "./"):
                    if f.startswith(pre):
                        f = f[len(pre):]
                        break
                if f.endswith(".py") and f not in files:
                    files.append(f)
    return files


# --- diff scoping (--diff): statement-level mutation scope ------------------
#
# mutmut 3.10 capabilities (inspected + verified empirically 2026-12-12):
# - only_mutate / do_not_mutate: FILE globs only (fnmatch on path,
#   configuration.py) - no function/class/line patterns exist.
# - do_not_mutate_patterns: per-line content regexes - rejected: matches are
#   textual (duplicate lines like `return None` everywhere), not positional.
# - `# pragma: no mutate start/end` regions in the SANDBOX copy: verified -
#   mutants inside pragma regions are not generated at all (count check on a
#   scratch package, module- and class-level). This is the mechanism:
#   AST-guided statement-boundary wrapping; keep = innermost enclosing
#   function (incl. decorators) or the direct module/class statement if the
#   hunk is outside any function.

def _is_test_path(rel):
    parts = Path(rel).parts
    base = parts[-1]
    if "tests" in parts[:-1] or "test" in parts[:-1]:
        return True
    return (base in ("tests.py", "test.py", "conftest.py")
            or base.startswith("test_") or base.startswith("tests")
            and base.endswith(".py"))


def _is_migration_path(rel):
    return "migrations" in Path(rel).parts[:-1]


def _is_generated_file(project: Path, rel):
    try:
        head = (project / rel).read_text(errors="ignore").splitlines()[:6]
    except OSError:
        return False
    markers = ("do not edit", "automatically generated", "code generated", "@generated")
    return any(m in ln.lower() for ln in head for m in markers)


def parse_unified_diff_py(diff_text):
    """git diff -U0 text -> ({repo_rel: {"hunks": [(new_start,new_end)], "deleted": bool}}, order)."""
    files, order, cur = {}, [], None
    old_path = None
    for ln in diff_text.splitlines():
        if ln.startswith("--- "):
            old_path = ln[4:].strip().split("\t")[0]
            if old_path.startswith("a/"):
                old_path = old_path[2:]
        elif ln.startswith("+++ "):
            new_path = ln[4:].strip().split("\t")[0]
            deleted = new_path == "/dev/null"
            path = old_path if deleted else (new_path[2:] if new_path.startswith("b/") else new_path)
            cur = path
            if path and path not in files:
                files[path] = {"hunks": [], "deleted": deleted}
                order.append(path)
            elif deleted and path in files:
                files[path]["deleted"] = True
        elif ln.startswith("@@") and cur and not files[cur]["deleted"]:
            m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", ln)
            if m:
                start = int(m.group(1))
                count = int(m.group(2)) if m.group(2) is not None else 1
                files[cur]["hunks"].append((start, count))  # (new_start, new_count); count 0 = pure deletion
    return files, order


def _stmt_span(node):
    start = node.lineno
    for d in getattr(node, "decorator_list", []) or []:
        start = min(start, d.lineno)
    return start, (node.end_lineno or start)


def _child_bodies(node):
    out = []
    for _, val in ast.iter_fields(node):
        if isinstance(val, list) and val and all(isinstance(x, ast.stmt) for x in val):
            out.append(val)
        elif isinstance(val, list):
            for x in val:
                if isinstance(x, ast.ExceptHandler) or type(x).__name__ == "match_case":
                    out.append(x.body)
    return out


def compute_file_scope(text, hunks):
    """Statement-level AST scope for one file.

    keep_ranges (1-indexed inclusive, original coordinates) = spans of the
    innermost statements intersecting changed hunk lines:
    - simple statement changed → its full span (multi-line calls/strings are
      owned by their statement);
    - changed line in a nested statement of a compound (if/for/def/...) →
      that nested statement (recursively), NOT the whole compound;
    - changed line in a compound header (def/class/if/elif line, decorators)
      → header lines only (start..first-body-stmt-1); the body is not kept
      unless its own statements changed;
    - changed line in a clause/gap (else:/except: line, blank/comment between
      statements) → unattributed, nothing kept.
    Ancestor headers of kept statements become context (pragma-tagged as
    non-mutating scaffolding at injection time), NOT keep ranges. A single
    huge statement (one giant literal/call) is kept whole - documented limit.
    """
    tree = ast.parse(text)
    n_lines = len(text.splitlines())
    changed = set()
    for start, count in hunks:
        if count > 0:
            changed.update(range(start, start + count))
        else:  # pure deletion: anchor on the lines either side of the gap
            for ln in (start, start + 1):
                if 1 <= ln <= n_lines:
                    changed.add(ln)
    stmts = []  # (start,end,depth,node,prefix) prefix = enclosing qualname + "."
    funcs = []  # (start,end,qual,decorated)

    def walk(node, depth, prefix):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.stmt):
                s, e = _stmt_span(child)
                stmts.append((s, e, depth, child, prefix))
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    qual = f"{prefix}{child.name}"
                    funcs.append((s, e, qual, bool(child.decorator_list)))
                    walk(child, depth + 1, qual + ".")
                elif isinstance(child, ast.ClassDef):
                    qual = f"{prefix}{child.name}"
                    walk(child, depth + 1, qual + ".")
                else:
                    walk(child, depth + 1, prefix)
            else:
                walk(child, depth, prefix)

    walk(tree, 0, "")
    keep, kept_statements, unattributed = [], [], []

    def label(prefix, node, s, suffix=""):
        where = prefix.rstrip(".") or "<module>"
        return f"{where}:{type(node).__name__}{suffix}@{s}"

    for ln in sorted(changed):
        cands = [x for x in stmts if x[0] <= ln <= x[1]]
        if not cands:
            unattributed.append(ln)
            continue
        s, e, _depth, node, prefix = min(cands, key=lambda x: (x[1] - x[0], -x[2], -x[0]))
        child_spans = [_stmt_span(c) for b in _child_bodies(node) for c in b]
        if not child_spans:
            keep.append((s, e))
            lab = label(prefix, node, s)
            if lab not in kept_statements:
                kept_statements.append(lab)
            continue
        if any(cs <= ln <= ce for cs, ce in child_spans):
            keep.append((s, e))  # tie/one-line-suite: innermost already chosen; keep whole
            lab = label(prefix, node, s)
            if lab not in kept_statements:
                kept_statements.append(lab)
            continue
        header_end = min(cs for cs, _ in child_spans) - 1
        if ln <= header_end:
            keep.append((s, header_end))
            lab = label(prefix, node, s, suffix=f"header-{header_end}")
            if lab not in kept_statements:
                kept_statements.append(lab)
        else:
            unattributed.append(ln)
    keep.sort()
    merged = []
    for s, e in keep:
        if merged and s <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    functions, decorated = [], []
    for fs, fe, qual, is_dec in funcs:
        if any(fs <= ke and ks <= fe for ks, ke in merged):
            functions.append(qual)
            if is_dec:
                decorated.append(qual)
    return {"keep_ranges": merged, "functions": functions,
            "kept_statements": kept_statements, "decorated_functions_in_scope": decorated,
            "unattributed_lines": unattributed}


def apply_scope_pragmas(text, keep_ranges):
    """Wrap out-of-keep statements in `# pragma: no mutate start/end` regions
    and tag ancestor scaffolding lines with trailing bare pragmas.

    Returns (new_text, wraps, wrapped_to_orig, info) where wrapped_to_orig[i] is the
    original 1-indexed line for wrapped line i+1 (None for inserted lines) -
    used post-run to verify no mutant landed outside keep_ranges (in original
    coordinates; mutmut .meta spans are in wrapped coordinates).
    info = {"trailing_pass_added": bool, "scaffold_tagged_lines": [..]}.

    Leak fix (root cause of the #110 4-mutant leak): the previous fallback for
    a region wrapping the LAST module statement used per-line trailing pragmas,
    but bare pragmas on interior lines of a parenthesized multi-line call are
    not registered by mutmut's PragmaVisitor (it only scans statement trailing
    comments, compound headers, and the FIRST paren-whitespace line), so
    mutants on those lines leaked. A start/end region wrapping the last module
    statement has the same scan-order problem (end-pragma sits in the module
    footer, scanned at leave_Module). Fix: keep start/end regions uniform and,
    when a region ends at the last module statement, append a sandbox-only
    `pass` after it so the end-pragma is a leading line of `pass` and scans
    in-order during the module body scan. Verified: no mutants generated
    inside such regions, no PragmaParseError.

    Scaffolding lines (ancestor def/class/if headers, else/except/elif lines -
    lines of a partially-kept compound statement that are in no child statement
    and no keep range) get trailing `# pragma: no mutate` so context lines
    generate no mutants. Residual: interior lines of a multi-line def/class
    header (e.g. continuation-line defaults) may not register (same paren
    limitation) - post-run verification fails loud on any such leak."""
    tree = ast.parse(text)
    wraps = []  # (start_line, end_line, indent)
    tag_lines = set()
    str_skip = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Constant, ast.JoinedStr)) and isinstance(
                getattr(node, "value", ""), (str, bytes)):
            if node.end_lineno and node.end_lineno > node.lineno:
                str_skip.update(range(node.lineno, node.end_lineno))

    def within_keep(s, e):
        return any(s >= ks and e <= ke for ks, ke in keep_ranges)

    def disjoint(s, e):
        return all(e < ks or s > ke for ks, ke in keep_ranges)

    def scaffolding(st):
        child_spans = [_stmt_span(c) for b in _child_bodies(st) for c in b]
        s, e = _stmt_span(st)
        for ln in range(s, e + 1):
            if any(cs <= ln <= ce for cs, ce in child_spans):
                continue
            if any(ks <= ln <= ke for ks, ke in keep_ranges):
                continue
            if ln not in str_skip:
                tag_lines.add(ln)

    def process_body(stmts):
        groups = []  # [start, end, [stmt,...]] merging same-line (semicolon) stmts
        for st in stmts:
            s, e = _stmt_span(st)
            if groups and s <= groups[-1][1]:
                groups[-1][1] = max(groups[-1][1], e)
                groups[-1][2].append(st)
            else:
                groups.append([s, e, [st]])
        for s, e, sts in groups:
            if within_keep(s, e):
                continue
            if disjoint(s, e):
                wraps.append((s, e, " " * sts[0].col_offset))
                continue
            for st in sts:  # partial overlap: tag scaffolding, recurse sub-bodies
                scaffolding(st)
                for sub in _child_bodies(st):
                    process_body(sub)

    process_body(tree.body)
    lines = text.splitlines()
    applied_tags = []
    for ln in sorted(tag_lines):
        if not lines[ln - 1].strip() or lines[ln - 1].rstrip().endswith("\\"):
            continue
        lines[ln - 1] = lines[ln - 1].rstrip() + "  # pragma: no mutate"
        applied_tags.append(ln)
    trailing_pass = bool(tree.body and any(
        e == _stmt_span(tree.body[-1])[1] for _, e, _ in wraps))
    starts = {s: ind for s, e, ind in wraps}
    ends = {}
    for s, e, ind in wraps:
        ends.setdefault(e, ind)
    out, w2o = [], []
    for i, ln in enumerate(lines, 1):
        if i in starts:
            out.append(starts[i] + "# pragma: no mutate start")
            w2o.append(None)
        out.append(ln)
        w2o.append(i)
        if i in ends:
            out.append(ends[i] + "# pragma: no mutate end")
            w2o.append(None)
    if trailing_pass:
        out.append("pass")
        w2o.append(None)
    new_text = "\n".join(out) + ("\n" if text.endswith("\n") or text else "")
    info = {"trailing_pass_added": trailing_pass, "scaffold_tagged_lines": applied_tags}
    return new_text, wraps, w2o, info


def dry_mutant_estimates(venv_py, per_file):
    """Cheap mutmut3 generation counts (no tests run) via mutate_file_contents
    in a minimal-config scratch dir. per_file: {rel: {"full": text, "scoped": text}}.
    Best-effort: returns {"error": ...} on any failure instead of raising."""
    scratch = Path("/tmp/opencode") / f"pmut-dry-{os.getpid()}"
    try:
        scratch.mkdir(parents=True, exist_ok=True)
        (scratch / "pyproject.toml").write_text('[tool.mutmut]\nsource_paths=["."]\nmutants_dir="mutants"\n')
        payload = scratch / "payload.json"
        payload.write_text(json.dumps(per_file))
        script = scratch / "dry.py"
        script.write_text(
            "import json, sys\n"
            "from mutmut.mutation.file_mutation import mutate_file_contents\n"
            "data = json.load(open(sys.argv[1]))\n"
            "out = {}\n"
            "for rel, variants in data.items():\n"
            "    out[rel] = {}\n"
            "    for kind, text in variants.items():\n"
            "        try:\n"
            "            out[rel][kind] = len(mutate_file_contents(rel, text).mutant_names)\n"
            "        except Exception as e:\n"
            "            out[rel][kind] = None\n"
            "print(json.dumps(out))\n")
        env = dict(os.environ); env["PYTHONDONTWRITEBYTECODE"] = "1"
        r = subprocess.run([str(venv_py), str(script), str(payload)], cwd=scratch, env=env,
                           capture_output=True, text=True, timeout=300)
        if r.returncode != 0:
            return {"error": f"dry estimate rc={r.returncode}: {r.stderr.strip()[-500:]}"}
        return {"counts": json.loads(r.stdout.strip().splitlines()[-1])}
    except Exception as e:
        return {"error": f"dry estimate failed: {e}"}
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def compute_diff_scope(wt: Path, project: Path, base: str, venv_py=None, estimate=True):
    """Scope provenance for --diff <base>: changed prod hunks vs <base>...HEAD."""
    def git(*a):
        r = subprocess.run(["git", "-C", str(wt), *a], capture_output=True, text=True, timeout=300)
        if r.returncode != 0:
            raise SystemExit(f"[parallel-mutmut] FATAL: git {' '.join(a)} failed: {r.stderr.strip()[:500]}")
        return r.stdout

    git("rev-parse", "--verify", f"{base}^{{commit}}")
    merge_base = git("merge-base", base, "HEAD").strip()
    repo_root = Path(git("rev-parse", "--show-toplevel").strip())
    try:
        project_rel = str(project.relative_to(repo_root))
    except ValueError:
        project_rel = ""
    if project_rel == ".":
        project_rel = ""
    diff_text = git("diff", "-U0", f"{base}...HEAD", "--", "*.py")
    parsed, order = parse_unified_diff_py(diff_text)
    excluded = {"test": [], "migrations": [], "generated": [], "deleted": [],
                "outside_project": [], "missing_in_worktree": []}
    scope_files, per_file_full = [], {}
    for repo_rel in order:
        info = parsed[repo_rel]
        if project_rel:
            if not (repo_rel == project_rel or repo_rel.startswith(project_rel + "/")):
                excluded["outside_project"].append(repo_rel)
                continue
            rel = repo_rel[len(project_rel) + 1:] if repo_rel != project_rel else repo_rel
        else:
            rel = repo_rel
        if info["deleted"]:
            excluded["deleted"].append(rel)
            continue
        if _is_test_path(rel):
            excluded["test"].append(rel)
            continue
        if _is_migration_path(rel):
            excluded["migrations"].append(rel)
            continue
        if not (project / rel).exists():
            excluded["missing_in_worktree"].append(rel)
            continue
        if _is_generated_file(project, rel):
            excluded["generated"].append(rel)
            continue
        text = (project / rel).read_text(errors="ignore")
        try:
            fs = compute_file_scope(text, info["hunks"])
        except SyntaxError as e:
            raise SystemExit(f"[parallel-mutmut] FATAL: cannot AST-parse changed prod file {rel}: {e}")
        fs["hunks"] = [{"new_start": s, "new_count": c} for s, c in info["hunks"]]
        fs["repo_rel"] = repo_rel
        per_file_full[rel] = {"scope": fs, "text": text}
        scope_files.append(rel)
    dirty = []
    status = git("status", "--porcelain")
    dirty_repo_rels = {ln[3:].strip().strip('"') for ln in status.splitlines() if len(ln) > 3}
    for rel in scope_files:
        if per_file_full[rel]["scope"]["repo_rel"] in dirty_repo_rels:
            dirty.append(rel)
    estimate_info = None
    if venv_py is not None and estimate and scope_files:
        variants = {}
        for rel in scope_files:
            entry = per_file_full[rel]
            scoped_text, _, _, _ = apply_scope_pragmas(entry["text"], entry["scope"]["keep_ranges"])
            variants[rel] = {"full": entry["text"], "scoped": scoped_text}
        estimate_info = dry_mutant_estimates(venv_py, variants)
    files_info = {}
    for rel in scope_files:
        fs = per_file_full[rel]["scope"]
        files_info[rel] = {"repo_rel": fs["repo_rel"], "hunks": fs["hunks"],
                           "functions": fs["functions"], "kept_statements": fs["kept_statements"],
                           "decorated_functions_in_scope": fs["decorated_functions_in_scope"],
                           "keep_ranges": [list(r) for r in fs["keep_ranges"]],
                           "unattributed_lines": fs["unattributed_lines"]}
    scope = {"base": base, "merge_base": merge_base, "repo_root": str(repo_root),
             "project_rel": project_rel, "prod_files": scope_files, "files": files_info,
             "excluded": excluded, "excluded_counts": {k: len(v) for k, v in excluded.items()},
             "worktree_dirty_targets": dirty, "mutant_estimate": estimate_info}
    if scope_files:
        cnt = (estimate_info or {}).get("counts") or {}
        totals = {"full": None, "scoped": None}
        for kind in ("full", "scoped"):
            vals = [cnt.get(r, {}).get(kind) for r in scope_files]
            totals[kind] = sum(vals) if vals and all(v is not None for v in vals) else None
        scope["mutant_estimate_totals"] = totals
    return scope


def source_dirs_for(targets, project: Path):
    """Package dirs for source_paths. Must be dirs, not files: a file-level
    source_path copies just that file without its package __init__.py,
    imports then resolve to the ORIGINAL tree and mutmut stops with
    'could not find any test case for any mutant' having run nothing
    (measured on common/parsers.py, 2026-12-12)."""
    dirs = []
    for t in targets:
        d = Path(t).parent
        while str(d) != "." and (project / d / "__init__.py").exists():
            d = d.parent
        if str(d) not in dirs:
            dirs.append(str(d))
    return dirs or ["."]


def rewrite_mutmut_config3(sandbox: Path, source_dirs, only_mutate, nodeids, mutants_dir):
    """Replace the sandbox copy's mutmut config with a mutmut>=3 one.

    Sandbox copies only; the source tree is never touched. Any pre-existing
    [tool.mutmut]/[mutmut] section (written for mutmut 2.x flags mutmut 3
    ignores) is replaced wholesale, so nothing silently falls back to
    mutmut3 defaults. mutants_dir lives under --out so re-running with the
    same --out reuses mutmut3's own cache instead of regenerating.
    """
    def toml_list(xs):
        return "[" + ", ".join(json.dumps(x) for x in xs) + "]"
    py = sandbox / "pyproject.toml"
    block = ("[tool.mutmut]\n"
             f"source_paths = {toml_list(source_dirs)}\n"
             f"only_mutate = {toml_list(only_mutate)}\n"
             f"pytest_add_cli_args_test_selection = {toml_list(nodeids)}\n"
             f"mutants_dir = {json.dumps(str(mutants_dir))}\n")
    if py.exists():
        txt = py.read_text(errors="ignore")
        new, n = re.subn(r"(?ms)^\[tool\.mutmut\].*?(?=^\[|\Z)", block, txt)
        py.write_text(new if n else txt.rstrip() + "\n\n" + block)
        return
    cfg = sandbox / "setup.cfg"
    ini = ("[mutmut]\n"
           "source_paths=\n" + "".join(f"    {d}\n" for d in source_dirs) +
           "only_mutate=\n" + "".join(f"    {f}\n" for f in only_mutate) +
           "pytest_add_cli_args_test_selection=\n" + "".join(f"    {n_}\n" for n_ in nodeids) +
           f"mutants_dir=\n    {mutants_dir}\n")
    if cfg.exists():
        txt = cfg.read_text(errors="ignore")
        new, n = re.subn(r"(?ms)^\[mutmut\].*?(?=^\[|\Z)", ini, txt)
        cfg.write_text(new if n else txt.rstrip() + "\n\n" + ini)
    else:
        cfg.write_text(ini)


def read_mutmut3_results(mutants_dir: Path):
    """mutants/<rel>.meta JSON -> sorted [{file,line,index,status,name}]."""
    out = []
    if not mutants_dir.is_dir():
        return out
    for meta in sorted(mutants_dir.rglob("*.meta")):
        rel = str(meta.relative_to(mutants_dir))[:-len(".meta")]
        try:
            data = json.loads(meta.read_text(errors="ignore"))
        except (OSError, ValueError):
            continue
        spans = data.get("source_span_by_key") or {}
        for name, code in (data.get("exit_code_by_key") or {}).items():
            span = spans.get(name) or [0]
            try:
                idx = int(name.rsplit("__mutmut_", 1)[1].split("__")[0])
            except (IndexError, ValueError):
                idx = 0
            out.append({"file": rel, "line": int(span[0]), "index": idx,
                        "status": MUT3_STATUS.get(code, "ok_suspicious"), "name": name})
    out.sort(key=lambda r: (r["file"], r["line"], r["index"], r["name"]))
    return out


# --- postgres (single DB per run) ---------------------------------------------

def pg_binaries():
    cands = []
    if os.environ.get("PG18_BIN"):
        cands.append(Path(os.environ["PG18_BIN"]))
    cands.append(Path("/home/boredompeaks/pg18/usr/lib/postgresql/18/bin"))
    for c in cands:
        if (c / "createdb").exists():
            return c
    w = shutil.which("createdb")
    return Path(w).parent if w else None


def pg_url_and_env(base_url, dbname):
    u = urlparse(base_url)
    env = dict(os.environ)
    if u.password:
        env["PGPASSWORD"] = u.password
    url = urlunparse(u._replace(path="/" + dbname))
    parts = []
    if u.hostname:
        parts += ["-h", u.hostname]
    if u.port:
        parts += ["-p", str(u.port)]
    if u.username:
        parts += ["-U", u.username]
    return url, env, parts


def pg_createdb_dropdb(action, base_url, dbname, bindir):
    _, env, parts = pg_url_and_env(base_url, dbname)
    cmd = ([str(bindir / "createdb"), *parts, dbname] if action == "create"
           else [str(bindir / "dropdb"), *parts, "--if-exists", "--force", dbname])
    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=120)
    if action == "create" and r.returncode != 0:
        raise RuntimeError(f"createdb {dbname} failed: {r.stderr.strip()}")
    return r.returncode == 0


# --- aggregation (single result set; fail loud on any incompleteness) ---------

EVIDENCE_FILES = ("mutants.json", "mutants.partial.json", "summary.json",
                  "summary.txt", "mutmut.log", "shard_selection.json")


def archive_prior_evidence(out: Path, tag: str = None):
    """Copy any pre-existing evidence in `out` to out/archive/<tag>-<pid>/[-N]
    before a new run overwrites it; returns the archive dir, or None if there
    was nothing to archive. Copy (not move): the out/ paths stay the current
    run's live evidence paths, and a failed/interrupted rerun cannot destroy
    the previous run's evidence."""
    present = [n for n in EVIDENCE_FILES if (out / n).is_file()]
    if not present:
        return None
    stamp = tag or time.strftime("%Y%m%d-%H%M%S")
    dest = make_unique_dir(out / "archive", f"{stamp}-{os.getpid()}")
    for n in present:
        shutil.copy2(out / n, dest / n)
    return dest


def aggregate(out: Path, results, wall, mode, shard_selection=None, extra_problems=(),
              archive_prior=True):
    if archive_prior:
        archived = archive_prior_evidence(out)
        if archived is not None:
            log(f"archived prior run evidence to {archived}")
    problems = list(extra_problems)
    seen = {}
    for r in results:
        key = (r["file"], r["line"], r["index"])
        if key in seen:
            problems.append(f"duplicate key {key}")
        seen[key] = r["status"]
    counts = {}
    for st in seen.values():
        counts[st] = counts.get(st, 0) + 1
    if counts.get("untested"):
        problems.append(f"{counts['untested']} mutants untested/not-checked (incomplete run)")
    if seen and counts.get("ok_killed", 0) == 0 and counts.get("bad_survived", 0) == len(seen):
        # All-survive is the signature of "mutants generated but never
        # applied" (the old silent patch/path trap class). A genuinely weak
        # suite can also land here; partial output + exit 3 force a check.
        problems.append("ALL-SURVIVE guard: 0 killed, every mutant survived - mutants may "
                        "not have applied; verify before trusting this score")
    mutants = [{"file": f, "line": l, "index": i, "status": st}
               for (f, l, i), st in sorted(seen.items())]
    (out / ("mutants.partial.json" if problems else "mutants.json")).write_text(json.dumps(mutants, indent=1))
    survivors = [m for m in mutants if m["status"] == "bad_survived"]
    # mutmut3 .meta exposes no operator/mutation-type field; cheapest honest
    # grouping is mutmut3's own key structure (qualname__mutmut_N): group
    # survivors by enclosing qualname. No classifier is built here.
    by_fn = {}
    name_by_key = {(r["file"], r["line"], r["index"]): r.get("name", "") for r in results}
    for m in survivors:
        fn = name_by_key.get((m["file"], m["line"], m["index"]), "").rsplit("__mutmut_", 1)[0]
        by_fn.setdefault(f"{m['file']}::{fn}", []).append(f"{m['file']}:{m['line']}:{m['index']}")
    summary = {"mode": mode, "wall_seconds": round(wall, 1),
               "total": len(mutants), "counts": counts,
               "score": round(counts.get("ok_killed", 0) / len(mutants), 4) if mutants else None,
               "survivors": [f"{m['file']}:{m['line']}:{m['index']}" for m in survivors],
               "survivors_by_function": by_fn,
               "problems": problems}
    if shard_selection is not None:
        summary["shard_selection"] = shard_selection
    (out / "summary.json").write_text(json.dumps(summary, indent=1))
    lines = [f"total={len(mutants)} killed={counts.get('ok_killed',0)} "
             f"suspicious={counts.get('ok_suspicious',0)} survived={counts.get('bad_survived',0)} "
             f"timeout={counts.get('bad_timeout',0)} skipped={counts.get('skipped',0)} "
             f"no_tests={counts.get('no_tests',0)} untested={counts.get('untested',0)}"]
    if mutants:
        lines.append(f"score={counts.get('ok_killed',0)/len(mutants):.4f} wall={wall:.1f}s")
    for m in survivors:
        lines.append(f"    bad_survived {m['file']}:{m['line']}:{m['index']}")
    for p in problems:
        lines.append(f"PROBLEM: {p}")
    (out / "summary.txt").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))
    return problems


def main():
    ap = argparse.ArgumentParser(description="Parallel mutmut >=3 (native --max-children, one tmpfs sandbox)")
    ap.add_argument("worktree", help="repo worktree (or its backend/ project dir)")
    ap.add_argument("--paths-to-mutate", default="", help="comma-separated, relative to project root (required unless --diff given; with --diff it intersects the diff scope)")
    ap.add_argument("--diff", metavar="BASE",
                    help="RECOMMENDED for PR gates: scope mutants to statements intersecting changed prod hunks in "
                         "`git diff -U0 BASE...HEAD` (tests/migrations/generated excluded, never targets). "
                         "Pass your PR base branch or sha explicitly, e.g. --diff origin/main (the harness "
                         "never guesses a default branch). Full-file mode = omit --diff.")
    ap.add_argument("--allow-empty", action="store_true",
                    help="--diff only: allow a scope/run with 0 mutants in scope instead of loud error exit 3")
    ap.add_argument("--no-mutant-estimate", action="store_true",
                    help="--diff only: skip the cheap mutmut3 dry generation counts (full vs scoped)")
    ap.add_argument("--use-patch-file", help="restrict only_mutate to patched files (file-level only; mutmut3 has no line-level patch mode; mutually exclusive with --diff)")
    ap.add_argument("--runner", help="pytest runner command, e.g. 'python -m pytest tests/x.py'")
    ap.add_argument("--runner-labels", help="Django test labels; translated to pytest nodeids")
    ap.add_argument("--shards", default="auto",
                    help="int >=1, or 'auto' (default): machine-wide budget 6 shared with "
                         "concurrent builders, floor 2. --sync forces 1.")
    ap.add_argument("--engine", choices=("sqlite", "postgres"), default="sqlite")
    ap.add_argument("--database-url", help="base URL (required for --engine postgres; else $DATABASE_URL)")
    ap.add_argument("--sandbox-root", help="override default /dev/shm (tmpfs-only policy; explicit = your responsibility)")
    ap.add_argument("--out", help="output dir (default: S6 reports-parallel/<timestamp>, exclusive per run); reusing the same --out reuses mutmut3's cache and first copies prior summary.*/mutants*.json/mutmut.log/shard_selection.json to <out>/archive/<run>/")
    ap.add_argument("--venv", help="venv with mutmut>=3 + pytest (default: <project>/venv, else factory venv)")
    ap.add_argument("--timeout-per-shard", type=int, default=1800)
    ap.add_argument("--extra-args", default="", help="extra mutmut args appended verbatim (split)")
    ap.add_argument("--keep-sandboxes", action="store_true")
    ap.add_argument("--sync", action="store_true", help="baseline: --max-children 1")
    ap.add_argument("--nice", choices=("auto", "always", "never"), default="auto")
    args = ap.parse_args()
    args.paths_to_mutate_list = [p.strip() for p in args.paths_to_mutate.split(",") if p.strip()]

    args._shard_selection = None
    if args.sync:
        args.shards = 1
    elif args.shards == "auto":
        sel = resolve_auto_shards()
        sel["requested"] = "auto"
        args._shard_selection = sel
        args.shards = sel["chosen"]
        log(f"shards=auto: others_found={sel['others_found']} others_shards={sel['others_shards']} "
            f"budget={sel['budget']} chosen={sel['chosen']} (floor={AUTO_SHARD_FLOOR})")
    else:
        try:
            args.shards = int(args.shards)
        except ValueError:
            ap.error("--shards must be an int >= 1 or 'auto'")
    if args.shards < 1:
        ap.error("--shards must be >= 1")
    if args.shards > AUTO_SHARD_BUDGET:
        log(f"WARNING: --shards {args.shards} exceeds machine budget {AUTO_SHARD_BUDGET} (12-core/7GB box)")

    wt = Path(args.worktree).resolve()
    project = wt if (wt / "manage.py").exists() else (wt / "backend" if (wt / "backend" / "manage.py").exists() else None)
    if project is None:
        ap.error(f"no manage.py in {wt} or {wt}/backend")
    venv = Path(args.venv).resolve() if args.venv else (project / "venv")
    if not (venv / "bin" / "python").exists() or not (venv / "bin" / "mutmut").exists():
        venv = Path.home() / ".local/share/factory-venv"
        log(f"no venv at --venv/default; falling back to factory venv {venv}")
    venv_py = venv / "bin" / "python"
    if not venv_py.exists() or not (venv / "bin" / "mutmut").exists():
        ap.error(f"venv not found at {venv} (need bin/python + bin/mutmut with mutmut>=3 + pytest)")
    ver = subprocess.run([str(venv_py), "-c", "import mutmut;print(getattr(mutmut,'__version__',''))"],
                         capture_output=True, text=True).stdout.strip()
    try:
        major = int(ver.split(".")[0])
    except (ValueError, IndexError):
        major = None
    if major is None or major < 3:
        ap.error(f"venv mutmut is {ver!r} ({venv}); this harness requires mutmut>=3 (clean break, no 2.x support). "
                 f"Upgrade: {venv_py.parent / 'pip'} install -U 'mutmut>=3' pytest pytest-django")
    if subprocess.run([str(venv_py), "-c", "import pytest"],
                      capture_output=True, text=True).returncode != 0:
        ap.error(f"venv {venv} has mutmut {ver} but no pytest; mutmut>=3 is pytest-only. "
                 "Install pytest (+pytest-django for Django tests) into that venv.")

    if args.runner_labels:
        nodeids = [django_label_to_nodeid(lb, project) for lb in args.runner_labels.split()]
        log(f"translated Django labels to pytest nodeids: {nodeids}")
    elif args.runner and "pytest" in args.runner:
        toks = args.runner.split()
        nodeids = [t for t in toks[toks.index("pytest") + 1:] if not t.startswith("-")]
        log(f"pytest selection taken from --runner: {nodeids}")
    elif args.runner:
        ap.error("mutmut>=3 is pytest-only: pass --runner-labels (translated to pytest nodeids) "
                 "or a --runner containing pytest; `manage.py test` runners are unsupported")
    else:
        ap.error("give --runner or --runner-labels")

    if not args.paths_to_mutate_list and not args.diff:
        ap.error("give --paths-to-mutate (full-file mode) or --diff BASE (hunk-scoped mode)")
    if args.diff and args.use_patch_file:
        ap.error("--diff and --use-patch-file are mutually exclusive (use --diff for hunk scope)")

    targets = list(args.paths_to_mutate_list)
    patch_filter_note = "none"
    scope_info = None
    scope_maps = {}  # rel -> wrapped_to_orig line mapping (post-run scope verification)
    skip_run = False
    if args.diff:
        scope_info = compute_diff_scope(
            wt, project, args.diff, venv_py=venv_py, estimate=not args.no_mutant_estimate)
        scoped_files = list(scope_info["prod_files"])
        if targets:
            inter = [f for f in scoped_files if f in targets]
            scope_info["excluded"]["not_in_paths_to_mutate"] = [f for f in scoped_files if f not in targets]
            scope_info["excluded_counts"]["not_in_paths_to_mutate"] = len(scope_info["excluded"]["not_in_paths_to_mutate"])
            scope_info["requested_but_unchanged"] = [t for t in targets if t not in scoped_files]
            log(f"--diff intersected with --paths-to-mutate: {scoped_files} -> {inter} "
                f"(requested-but-unchanged excluded: {scope_info['requested_but_unchanged']})")
            scoped_files = inter
        log(f"--diff {args.diff} (merge-base {scope_info['merge_base'][:12]}): "
            f"prod files={scoped_files} excluded={scope_info['excluded_counts']}")
        for rel in scoped_files:
            fi = scope_info["files"][rel]
            log(f"  scope {rel}: enclosing-functions={fi['functions']} kept-statements={len(fi['kept_statements'])} "
                f"decorated-zero-coverage={fi['decorated_functions_in_scope']} hunks={len(fi['hunks'])}")
        if scope_info["worktree_dirty_targets"]:
            log(f"WARNING: --diff scope is vs HEAD but these scoped files have uncommitted changes: "
                f"{scope_info['worktree_dirty_targets']} (scope may be stale for them)")
        est_totals = scope_info.get("mutant_estimate_totals") or {}
        if (est_totals.get("scoped") == 0 and not args.allow_empty):
            ap.error(f"--diff scope generated 0 mutants in scope (files={scoped_files}); "
                     "refusing to run an empty scope (pass --allow-empty to override)")
        targets = scoped_files
        patch_filter_note = f"diff-scoped vs {args.diff} (statement-level scope)"
        if not targets:
            if not args.allow_empty:
                ap.error(f"--diff {args.diff}: no prod files in scope (excluded={scope_info['excluded_counts']}); "
                         "refusing empty scope (pass --allow-empty to override)")
            skip_run = True
            log("--allow-empty: 0 prod files in --diff scope; writing empty-scoped summary without running mutmut")
    if args.use_patch_file:
        pf = patch_target_files(args.use_patch_file)
        extra = [f for f in pf if f not in targets]
        targets += extra
        patch_filter_note = (f"file-level only (mutmut>=3 has no --use-patch-file; patched files "
                             f"added to only_mutate: {extra or 'none extra'}); mutants outside the "
                             "PR hunks WILL be generated and run")
        log(f"WARNING: --use-patch-file: {patch_filter_note}")

    try:
        nice = args.nice == "always" or (args.nice == "auto" and os.getloadavg()[0] > (os.cpu_count() or 4) / 2)
    except OSError:
        nice = args.nice == "always"

    fp = footprint(project)
    # sandbox copy + mutants/ copy inside it: budget ~2.3x tree plus slack
    need = int(fp * 2.3) + 50 * 2**20
    sandbox_root, why = pick_sandbox_root(args.sandbox_root, need)
    run_tag = time.strftime("%Y%m%d-%H%M%S")
    run_id = f"{run_tag}-{os.getpid()}"
    if args.out:
        out = Path(args.out).resolve()
        out.mkdir(parents=True, exist_ok=True)
    else:
        # Exclusive create: two runs starting in the same second must never
        # share a default out dir (the second would clobber the first's evidence).
        out = make_unique_dir(HERE / "reports-parallel", run_tag)
    args.out = str(out)
    # Archive prior evidence BEFORE anything below truncates it (shard_selection
    # here, mutmut.log mid-run, summary.*/mutants*.json in aggregate, the
    # interrupt handler's summary.txt). Explicit --out reuse keeps mutmut3
    # cache reuse (mutants/ untouched); prior evidence survives in the archive.
    archived = archive_prior_evidence(out, run_id)
    if archived is not None:
        log(f"archived prior run evidence from {out} to {archived}")
    if args._shard_selection is not None:
        (out / "shard_selection.json").write_text(json.dumps(args._shard_selection, indent=1))
    mutants_dir = out / "mutants"
    # Per-process sandbox root + exclusive create: never blind-rmtree a
    # pre-existing pmut-* dir. Same-second runs previously shared one root,
    # so one run's startup/cleanup rmtree deleted the other's sandbox.
    root = make_unique_dir(sandbox_root, f"pmut-{run_id}")
    sandbox = root / "sandbox"
    log(f"project={project} venv={venv} (mutmut {ver}) workers={args.shards} "
        f"footprint={fp//2**20}MiB need~{need//2**20}MiB sandbox={sandbox} [{why}] out={out}")
    if nice:
        log("load high -> running mutmut under `nice -n 10`")

    if skip_run:
        # --diff --allow-empty with an empty scope: emit provenance-rich empty
        # summary without running mutmut (never fall through with targets=[],
        # which mutmut3 would read as "mutate everything").
        scope_info["actual"] = {"total": 0, "in_scope": 0, "out_of_scope": 0}
        aggregate(out, [], 0.0, f"diff-{args.diff}",
                  shard_selection=args._shard_selection, archive_prior=False)
        summary = json.loads((out / "summary.json").read_text())
        summary["mutmut_version"] = ver
        summary["patch_filter"] = patch_filter_note
        summary["diff_scope"] = scope_info
        (out / "summary.json").write_text(json.dumps(summary, indent=1))
        with open(out / "summary.txt", "a") as fh:
            fh.write(f"diff_scope base={args.diff} merge_base={scope_info['merge_base']} "
                     f"prod_files=0 excluded={scope_info['excluded_counts']} (allow-empty)\n")
        cleanup_sandbox(root)
        log(f"done rc=0 (allow-empty diff scope) out={out}")
        return 0

    target_files = [project / p for p in args.paths_to_mutate_list if (project / p).is_file()]
    before = {str(p): sha256(p) for p in target_files}
    pg_bindir, pg_dbname = None, None
    problems, wall0 = [], time.time()

    def on_signal(signum, frame):
        global STOP
        STOP = True
        log(f"signal {signum}: stopping (cleanup in finally)")
        raise KeyboardInterrupt
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    try:
        copy_sandbox(project, sandbox, venv)
        if scope_info:
            for rel in targets:
                sf = sandbox / rel
                keep = [tuple(r) for r in scope_info["files"][rel]["keep_ranges"]]
                new_text, wraps, w2o, pinfo = apply_scope_pragmas(sf.read_text(errors="ignore"), keep)
                sf.write_text(new_text)
                scope_maps[rel] = w2o
                scope_info["files"][rel]["pragma_wrapped_statements"] = [[s, e] for s, e, _ in wraps]
                scope_info["files"][rel]["pragma_scaffold_tagged_lines"] = pinfo["scaffold_tagged_lines"]
                scope_info["files"][rel]["pragma_trailing_pass_added"] = pinfo["trailing_pass_added"]
            log(f"--diff: injected no-mutate pragma regions (sandbox copy only) for {len(targets)} file(s)")
        rewrite_mutmut_config3(sandbox, source_dirs_for(targets, project), targets, nodeids, mutants_dir)
        env = dict(os.environ); env["PYTHONDONTWRITEBYTECODE"] = "1"
        if args.engine == "sqlite":
            env["DATABASE_URL"] = "sqlite:///" + str(sandbox / "db.sqlite3")
        else:
            base = args.database_url or os.environ.get("DATABASE_URL", "")
            if not urlparse(base).hostname or urlparse(base).scheme not in ("postgres", "postgresql"):
                ap.error("--engine postgres needs a postgres --database-url or $DATABASE_URL")
            pg_bindir = pg_binaries()
            if not pg_bindir:
                ap.error("createdb/dropdb not found (set PG18_BIN or install postgresql-client)")
            pg_dbname = f"mutp_{run_tag.replace('-', '')}_{os.getpid()}"[:48]
            env["DATABASE_URL"] = pg_url_and_env(base, pg_dbname)[0]
            pg_createdb_dropdb("create", base, pg_dbname, pg_bindir)
            log(f"created postgres DB {pg_dbname} (single DB for the run; forked workers "
                "share its connection - see README postgres caveat)")
        cmd = [str(venv_py), "-m", "mutmut", "run", "--max-children", str(args.shards)]
        if args.extra_args:
            cmd += args.extra_args.split()
        if nice:
            cmd = ["nice", "-n", "10"] + cmd
        with open(out / "mutmut.log", "w") as lf:
            r = subprocess.run(cmd, cwd=sandbox, env=env, stdout=lf,
                               stderr=subprocess.STDOUT, timeout=args.timeout_per_shard,
                               start_new_session=True)
        log(f"mutmut run exit={r.returncode} (0 expected even with survivors); see {out/'mutmut.log'}")
        if r.returncode != 0:
            problems.append(f"mutmut run exit {r.returncode} (see mutmut.log)")
        subprocess.run([str(venv_py), "-m", "mutmut", "export-cicd-stats"], cwd=sandbox,
                       env=env, capture_output=True, text=True, timeout=300)
        cicd_data = None
        cicd = mutants_dir / "mutmut-cicd-stats.json"
        if cicd.exists():
            cicd_data = json.loads(cicd.read_text())
        results = read_mutmut3_results(mutants_dir)
        allow_empty_run = bool(args.allow_empty and not results)
        if cicd_data is None and not allow_empty_run:
            problems.append("no mutmut-cicd-stats.json produced (mutants/ empty?)")
        if not results and not allow_empty_run:
            if scope_info:
                problems.append(f"0 mutants in --diff scope (base={args.diff}; check pragma scope/test selection) "
                                "- loud failure unless --allow-empty")
            else:
                problems.append("0 mutants found in .meta files (check source_paths/only_mutate/test selection)")
        if scope_info and results:
            # Verify (in original line coordinates via the wrap mapping) that
            # no generated mutant sits outside the kept ranges.
            oos = 0
            leaked = []
            for r in results:
                w2o = scope_maps.get(r["file"])
                keep = [tuple(x) for x in scope_info["files"].get(r["file"], {}).get("keep_ranges", [])]
                orig = w2o[r["line"] - 1] if w2o and 1 <= r["line"] <= len(w2o) else None
                if orig is None or not any(ks <= orig <= ke for ks, ke in keep):
                    oos += 1
                    leaked.append(f"{r['file']}:{orig if orig is not None else r['line']}"
                                  f" ({r.get('name', '?')})")
            scope_info["actual"] = {"total": len(results), "in_scope": len(results) - oos,
                                    "out_of_scope": oos, "leaked_mutants": leaked}
            if oos:
                problems.append(f"--diff scope VIOLATED: {oos} mutants generated outside kept ranges "
                                f"(first: {leaked[:5]}; full list in summary.json diff_scope.actual.leaked_mutants; "
                                "pragma injection failed - see mutmut.log); refusing to report as scoped")
            log(f"--diff scope verification: {len(results) - oos}/{len(results)} mutants in scope")
        if cicd_data is not None and results:
            accounted = sum(cicd_data.get(k, 0) for k in
                            ("killed", "survived", "no_tests", "skipped", "suspicious", "timeout", "segfault"))
            if cicd_data.get("total") is not None and accounted != cicd_data["total"]:
                problems.append(f"cicd stats unaccounted: {accounted} of total={cicd_data['total']} "
                                "(mutants generated but not executed - see mutmut.log)")
            if args._shard_selection is not None and args.shards > cicd_data.get("total", 0):
                log(f"note: workers={args.shards} > mutants={cicd_data['total']} (auto cap-by-count is post-hoc on mutmut>=3)")
        wall = time.time() - wall0
        problems += aggregate(out, results, wall,
                              "sync" if args.sync else f"native-{args.shards}",
                              shard_selection=args._shard_selection, extra_problems=problems,
                              archive_prior=False)
        summary = json.loads((out / "summary.json").read_text())
        summary["mutmut_version"] = ver
        summary["patch_filter"] = patch_filter_note
        summary["cicd_stats"] = cicd_data
        if scope_info:
            summary["diff_scope"] = scope_info
            est = scope_info.get("mutant_estimate_totals") or {}
            act = scope_info.get("actual") or {}
            with open(out / "summary.txt", "a") as fh:
                fh.write(f"diff_scope base={args.diff} merge_base={scope_info['merge_base'][:12]} "
                         f"prod_files={len(scope_info['prod_files'])} excluded={scope_info['excluded_counts']} "
                         f"mutant_estimate_full={est.get('full')} scoped={est.get('scoped')} "
                         f"actual_total={act.get('total')} out_of_scope={act.get('out_of_scope')}\n")
        (out / "summary.json").write_text(json.dumps(summary, indent=1))
    except KeyboardInterrupt:
        problems.append("interrupted by signal")
        # Safe to truncate the live summary.txt: prior evidence was archived at startup.
        (out / "summary.txt").write_text("INCOMPLETE: interrupted\n")
    except SystemExit:
        raise
    except Exception as e:
        problems.append(str(e))
        log(f"FAILED: {e}")
        if not (out / "summary.txt").exists():
            (out / "summary.txt").write_text(f"FAILED: {e}\n")
    finally:
        src_bad = [p for p, h in before.items() if not Path(p).exists() or sha256(Path(p)) != h]
        if src_bad:
            log(f"WARNING: source files changed during run: {src_bad}")
            problems.append(f"source files changed: {src_bad}")
        if pg_dbname and pg_bindir:
            try:
                pg_createdb_dropdb("drop", args.database_url or os.environ.get("DATABASE_URL", ""), pg_dbname, pg_bindir)
                log(f"dropped postgres DB {pg_dbname}")
            except Exception as e:
                log(f"WARNING: dropdb {pg_dbname} failed: {e}")
        cleanup_sandbox(root, keep=args.keep_sandboxes)
    rc = 0 if not problems else 3
    log(f"done rc={rc} wall={time.time()-wall0:.1f}s workers={args.shards} out={out}")
    return rc


if __name__ == "__main__":
    sys.exit(main())
