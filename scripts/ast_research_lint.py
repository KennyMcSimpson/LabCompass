#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Zero-dependency Python AST static auditor for ML and scientific research code.
Uses only Python stdlib (ast, json, os, re, sys).
Supports inline exemptions via `# compass-allow: <CODE>`.

Modes:
  preflight : Rules 1-8 (P0/WARN scientific validity & leakage checks)
  audit     : Rules 9-12 (Minimalism, anti-patchwork, drop-in & diagnostic decoupling)
  all       : Rules 1-12 (Default)
"""

import ast
import json
import os
import re
import sys

SKIP_DIRS = {
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    "node_modules",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".research",
    "dist",
    "build",
}

MAX_FILES = 500
MAX_FILE_BYTES = 2 * 1024 * 1024

RE_ALLOW = re.compile(r"#\s*compass-allow:\s*([A-Z0-9_,\s-]+)")

TRAIN_TOKENS = {"train", "trn", "training", "probe", "adapt"}
STRICT_TEST_TOKENS = {"test", "testing", "holdout", "sealed"}
EVAL_TOKENS = {"test", "testing", "val", "valid", "validation", "eval", "evaluation", "holdout", "sealed"}
MASK_SLICE_TOKENS = {"mask", "masks", "idx", "idxs", "index", "indices", "valid", "keep", "sel", "select", "bool", "finite", "nonempty"}
# Note: omit bare "sub" so `re.sub(...)` never triggers false patient-split warnings.
PATIENT_TOKENS = {
    "subject",
    "subjects",
    "subj",
    "patient",
    "patients",
    "recording",
    "recordings",
    "session",
    "sessions",
    "pid",
}
PATIENT_ID_RE = re.compile(r"\b(?:rec_id|sub_id|subj_id|patient_id|subject_id|session_id)\b", re.IGNORECASE)
COT_PATTERNS = re.compile(
    r"(?:chain_of_thought|thinking_budget|thinking_mode|cot_thinking|cot_prompt|enable_thinking|use_cot|reasoning_effort|<think>)",
    re.IGNORECASE,
)

DATASET_VAR_TOKENS = {"dataset", "datasets", "benchmark", "corpus", "dataname"}
LAYER_INDEX_NOUNS = {"layer", "block", "head", "stage", "channel", "transformer"}
LAYER_INDEX_QUALIFIERS = {"idx", "id", "index", "num"}
LOADER_FILE_RE = re.compile(
    r"(?:^|/)(?:test_.*|.*_test|.*data(?:set|loader)?.*|.*loader.*|.*config.*|.*cli.*|.*registry.*)\.py$",
    re.IGNORECASE,
)
LOADER_FUNC_RE = re.compile(
    r"^(?:load_|get_dataset|build_dataset|make_loader|create_dataset|prepare_data|parse_args|main$)",
    re.IGNORECASE,
)
METHOD_FUNC_RE = re.compile(
    r"(?:^|_)(?:forward|loss|criterion|regularize|penalty|objective|step|update|compute|score|calibrate|gate)(?:$|_)",
    re.IGNORECASE,
)
EVAL_FUNC_RE = re.compile(r"^(?:eval|evaluate|benchmark|test_epoch|validate|run_eval)", re.IGNORECASE)
DIAG_FUNC_RE = re.compile(r"(?:diag|probe|debug|inspect|trace|profile|vis|plot)", re.IGNORECASE)
LOSS_TARGET_RE = re.compile(r"(?:^|_)(?:loss|obj|objective|cost|penalty)(?:$|_)", re.IGNORECASE)

SAFE_STANDARD_FLOATS = {
    0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 10.0, 100.0, 255.0,
    0.5, 0.25, 0.75, 0.1, 0.2, 0.01, 0.001, 0.05,
    0.9, 0.95, 0.99, 0.999, 0.9999,
}
EPS_NAMES = {
    "eps", "epsilon", "tol", "atol", "rtol", "min_val", "clamp_min",
    "lr", "learning_rate", "weight_decay", "dropout", "momentum", "beta", "betas",
}


def split_ident_tokens(text: str):
    if not text:
        return []
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(text))
    return [t.lower() for t in re.split(r"[^A-Za-z0-9]+", spaced) if t]


def has_any_token(text: str, vocab: set) -> bool:
    return any(t in vocab for t in split_ident_tokens(text))


def get_call_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = get_call_name(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    return ""


def get_kwarg(call: ast.Call, name: str):
    for kw in call.keywords:
        if kw.arg == name:
            return kw.value
    return None


def get_number(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return float(node.value)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        inner = get_number(node.operand)
        if inner is None:
            return None
        return -inner if isinstance(node.op, ast.USub) else inner
    return None


def is_float_literal_node(node) -> bool:
    if isinstance(node, ast.Constant) and isinstance(node.value, float):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return is_float_literal_node(node.operand)
    return False


def is_bool_literal(node, expected: bool) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, bool) and node.value is expected


def unwrap_numeric_cast(node: ast.AST) -> ast.AST:
    cur = node
    while isinstance(cur, ast.Call) and len(cur.args) == 1:
        fn = get_call_name(cur.func).split(".")[-1]
        if fn in ("float", "int"):
            cur = cur.args[0]
        else:
            break
    return cur


def is_allowed(lines, lineno: int, code: str) -> bool:
    for idx in (lineno - 1, lineno - 2):
        if 0 <= idx < len(lines):
            m = RE_ALLOW.search(lines[idx])
            if m:
                tokens = [t.strip().upper() for t in re.split(r"[\s,]+", m.group(1)) if t.strip()]
                if code.upper() in tokens or "ALL" in tokens:
                    return True
    return False


def normalize_slash(s: str) -> str:
    return s.replace("\\", "/").strip().lower()


def strip_inline_py_comment(line: str) -> str:
    in_quote = None
    escaped = False
    for i, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_quote:
            escaped = True
            continue
        if in_quote:
            if ch == in_quote:
                in_quote = None
        else:
            if ch in ("'", '"'):
                in_quote = ch
            elif ch == "#":
                return line[:i]
    return line


def collect_docstring_lines(tree: ast.AST) -> set:
    doc_lines = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.body and isinstance(node.body[0], ast.Expr):
                val = node.body[0].value
                if isinstance(val, ast.Constant) and isinstance(val.value, str):
                    start = getattr(node.body[0], "lineno", 0)
                    end = getattr(node.body[0], "end_lineno", start)
                    for ln in range(start, end + 1):
                        doc_lines.add(ln)
    return doc_lines


def extract_static_path_strings(node: ast.AST):
    """
    Extract contiguous static path segments from literals, `Path(...) / ...`, and `os.path.join(...)`.
    Preserves BOTH leading static prefixes (e.g. `os.path.join("data", "sealed_eval", fname)`)
    and trailing static suffixes (e.g. `Path(root_dir) / "data" / "sealed_eval" / "holdout.json"`).
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        # Flatten chained `/` path expressions left-to-right
        chain = []
        cur = node
        while isinstance(cur, ast.BinOp) and isinstance(cur.op, ast.Div):
            chain.append(cur.right)
            cur = cur.left
        chain.append(cur)
        chain.reverse()
        runs = []
        current = []
        for part in chain:
            if isinstance(part, ast.Constant) and isinstance(part.value, str):
                current.append(part.value)
            elif isinstance(part, ast.Call) and get_call_name(part.func).split(".")[-1] in ("Path", "PurePath", "PosixPath", "WindowsPath"):
                sub = extract_static_path_strings(part)
                if len(sub) == 1 and len(part.args) >= 1 and all(isinstance(a, ast.Constant) and isinstance(a.value, str) for a in part.args):
                    current.append(sub[0])
                else:
                    if current:
                        runs.append("/".join(p.strip("/") if i > 0 else p.rstrip("/") for i, p in enumerate(current)))
                        current = []
                    runs.extend(sub)
            else:
                if current:
                    runs.append("/".join(p.strip("/") if i > 0 else p.rstrip("/") for i, p in enumerate(current)))
                    current = []
        if current:
            runs.append("/".join(p.strip("/") if i > 0 else p.rstrip("/") for i, p in enumerate(current)))
        return runs
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = extract_static_path_strings(node.left)
        right = extract_static_path_strings(node.right)
        if len(left) == 1 and len(right) == 1 and isinstance(node.left, ast.Constant) and isinstance(node.right, ast.Constant):
            return [left[0] + right[0]]
        return left + right
    if isinstance(node, ast.Call):
        cname = get_call_name(node.func)
        short = cname.split(".")[-1]
        if short in ("Path", "PurePath", "PosixPath", "WindowsPath") or cname.endswith("path.join"):
            runs = []
            current = []
            for a in node.args:
                if isinstance(a, ast.Constant) and isinstance(a.value, str):
                    current.append(a.value)
                else:
                    if current:
                        runs.append("/".join(p.strip("/") if i > 0 else p.rstrip("/") for i, p in enumerate(current)))
                        current = []
                    runs.extend(extract_static_path_strings(a))
            if current:
                runs.append("/".join(p.strip("/") if i > 0 else p.rstrip("/") for i, p in enumerate(current)))
            return runs
    return []


def matches_sealed_path(val_norm: str, sealed_list) -> str:
    cleaned = re.sub(r"/+", "/", val_norm.replace("/./", "/")).strip("/")
    for sp in sealed_list:
        sp_clean = re.sub(r"/+", "/", sp.replace("/./", "/")).strip("/")
        if not sp_clean:
            continue
        if (
            cleaned == sp_clean
            or cleaned.endswith("/" + sp_clean)
            or cleaned.startswith(sp_clean + "/")
            or ("/" + sp_clean + "/") in ("/" + cleaned + "/")
        ):
            return sp
    return ""


def call_uses_model_parameters(node: ast.AST) -> bool:
    if node is None:
        return False
    if isinstance(node, ast.Call):
        if get_call_name(node.func).endswith(".parameters"):
            return True
    if isinstance(node, (ast.List, ast.Tuple)):
        for elt in node.elts:
            if isinstance(elt, ast.Dict):
                for k, v in zip(elt.keys, elt.values):
                    if isinstance(k, ast.Constant) and k.value == "params" and call_uses_model_parameters(v):
                        return True
            elif call_uses_model_parameters(elt):
                return True
    return False


def is_grad_zero_freeze(call: ast.Call) -> bool:
    cname = get_call_name(call.func)
    if cname.endswith(".grad.zero_"):
        return True
    if cname.endswith(".grad.fill_") or cname.endswith(".grad.mul_"):
        if call.args and get_number(call.args[0]) == 0.0:
            return True
    return False


def is_nn_module_class(cls_node) -> bool:
    if not isinstance(cls_node, ast.ClassDef):
        return False
    for base in cls_node.bases:
        bname = get_call_name(base)
        if bname == "Module" or bname.endswith(".Module") or "LightningModule" in bname:
            return True
    return False


def flatten_additive_terms(node: ast.AST):
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub)):
        return flatten_additive_terms(node.left) + flatten_additive_terms(node.right)
    return [node]


def is_magic_empirical_float(val: float) -> bool:
    aval = abs(val)
    if aval == 0.0 or aval <= 1e-4:
        return False
    if aval in SAFE_STANDARD_FLOATS:
        return False
    if aval.is_integer():
        return False
    for mc in (3.141592653589793, 2.718281828459045, 6.283185307179586, 1.4142135623730951, 0.6931471805599453):
        if abs(aval - mc) < 1e-3:
            return False
    return True


def is_layer_index_var(name_text: str) -> bool:
    toks = set(split_ident_tokens(name_text))
    return bool(toks & LAYER_INDEX_NOUNS) and bool(toks & LAYER_INDEX_QUALIFIERS)


def is_train_valid_mask_subscript(node: ast.AST) -> bool:
    """Allow safe train-only mask slicing such as `X_train[valid_mask]` or `X_train[is_valid]`."""
    if not isinstance(node, ast.Subscript):
        return False
    base_txt = ast.unparse(node.value)
    slice_txt = ast.unparse(node.slice)
    if not has_any_token(base_txt, TRAIN_TOKENS):
        return False
    if has_any_token(base_txt, EVAL_TOKENS) or has_any_token(slice_txt, STRICT_TEST_TOKENS):
        return False
    slice_toks = set(split_ident_tokens(slice_txt))
    if "val" in slice_toks or "validation" in slice_toks or "eval" in slice_toks:
        return False
    return bool(slice_toks & MASK_SLICE_TOKENS)


def is_no_grad_with(node: ast.With) -> bool:
    for item in node.items:
        ctx = (
            get_call_name(item.context_expr.func)
            if isinstance(item.context_expr, ast.Call)
            else get_call_name(item.context_expr)
        )
        if ctx.endswith("no_grad") or ctx.endswith("inference_mode"):
            return True
    return False


def has_no_grad_decorator(fn_node) -> bool:
    for dec in fn_node.decorator_list:
        dn = get_call_name(dec.func) if isinstance(dec, ast.Call) else get_call_name(dec)
        if dn.endswith("no_grad") or dn.endswith("inference_mode"):
            return True
    return False


def scan_file(filepath: str, relpath: str, sealed_evals, license_rules, mode: str = "all"):
    findings = []
    seen_keys = set()
    run_preflight = mode in ("preflight", "all")
    run_audit = mode in ("audit", "all")

    try:
        st = os.stat(filepath)
        if st.st_size > MAX_FILE_BYTES:
            return findings, None
        with open(filepath, "r", encoding="utf-8", errors="replace") as f:
            source = f.read()
    except OSError as exc:
        return findings, f"Could not read {relpath}: {exc}"

    lines = source.splitlines()

    def add(severity: str, code: str, lineno: int, message: str):
        if is_allowed(lines, lineno, code):
            return
        dedup_key = (code, lineno)
        if dedup_key in seen_keys:
            return
        seen_keys.add(dedup_key)
        findings.append(
            {
                "severity": severity,
                "code": code,
                "file": relpath,
                "line": lineno,
                "message": message,
            }
        )

    try:
        tree = ast.parse(source, filename=relpath)
    except SyntaxError as exc:
        add("WARN", "WARN_PY_SYNTAX", exc.lineno or 1, f"Python syntax error; skipped deep AST scan: {exc.msg}")
        return findings, None

    docstring_lines = collect_docstring_lines(tree)
    parent_map = {}
    for p in ast.walk(tree):
        for ch in ast.iter_child_nodes(p):
            parent_map[ch] = p

    def enclosing_scope(node):
        cur = node
        while cur in parent_map:
            cur = parent_map[cur]
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Module)):
                return cur
        return tree

    def enclosing_func(node):
        cur = node
        while cur in parent_map:
            cur = parent_map[cur]
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return cur
        return None

    def enclosing_class(node):
        cur = node
        while cur in parent_map:
            cur = parent_map[cur]
            if isinstance(cur, ast.ClassDef):
                return cur
        return None

    def inside_loop(node) -> bool:
        cur = node
        while cur in parent_map:
            cur = parent_map[cur]
            if isinstance(cur, (ast.For, ast.AsyncFor, ast.While)):
                return True
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                return False
        return False

    # Pre-collect top-level module code (outside defs/classes) for module-scope CoT checks
    module_top_src = "\n".join(
        ast.unparse(stmt)
        for stmt in tree.body
        if not isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
    )

    # =========================================================================
    # PREFLIGHT RULES (Rules 1-8)
    # =========================================================================
    if run_preflight:
        for rule in license_rules:
            compiled = rule["compiled"]
            for idx, line in enumerate(lines, start=1):
                if idx in docstring_lines:
                    continue
                code_part = strip_inline_py_comment(line).strip()
                if not code_part:
                    continue
                if compiled.search(code_part):
                    add(
                        "P0",
                        "P0_LICENSE_VIOLATION",
                        idx,
                        f"Matched license restriction ({rule['backbone']} / {rule['licenseName']}): {rule['reason']}",
                    )
                    break

        adamw_names = {"AdamW"}
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    if alias.name == "AdamW":
                        adamw_names.add(alias.asname or alias.name)

        norm_sealed = [normalize_slash(s).rstrip("/") for s in sealed_evals if str(s).strip()]
        has_patient_hint = any(tok in PATIENT_TOKENS for tok in split_ident_tokens(source)) or bool(
            PATIENT_ID_RE.search(source)
        )

        scope_grad_freeze = set()
        class_grad_freeze = set()
        scope_adamw_calls = {}
        class_adamw_calls = {}

        for node in ast.walk(tree):
            # Rule 1: Hardcoded sealed held-out eval path (supports leading/trailing dynamic join segments)
            if norm_sealed and isinstance(node, (ast.Constant, ast.BinOp, ast.Call)):
                parent = parent_map.get(node)
                if not (isinstance(parent, (ast.BinOp, ast.Call)) and len(extract_static_path_strings(parent)) > 0):
                    for extracted in extract_static_path_strings(node):
                        hit = matches_sealed_path(normalize_slash(extracted), norm_sealed)
                        if hit:
                            add(
                                "P0",
                                "P0_SEALED_EVAL_REF",
                                getattr(node, "lineno", 1),
                                f"Hardcoded reference to sealed held-out eval path `{hit}` before explicit unseal registration.",
                            )
                            break

            if isinstance(node, ast.Call):
                cname = get_call_name(node.func)
                short = cname.split(".")[-1]
                sc = enclosing_scope(node)
                cls_sc = enclosing_class(node)

                # Rule 2: AdamW weight decay on grad.zero_() frozen params
                if is_grad_zero_freeze(node):
                    scope_grad_freeze.add(sc)
                    if cls_sc is not None:
                        class_grad_freeze.add(cls_sc)

                if short in adamw_names:
                    wd_node = get_kwarg(node, "weight_decay")
                    wd_val = get_number(wd_node) if wd_node is not None else 0.01
                    first_arg = node.args[0] if node.args else get_kwarg(node, "params")
                    if (wd_val is None or wd_val > 0) and call_uses_model_parameters(first_arg):
                        ln = getattr(node, "lineno", 1)
                        scope_adamw_calls.setdefault(sc, []).append(ln)
                        if cls_sc is not None:
                            class_adamw_calls.setdefault(cls_sc, []).append(ln)

                # Rule 3: Unshuffled training/probe DataLoader
                if short == "DataLoader":
                    has_sampler = get_kwarg(node, "sampler") is not None or get_kwarg(node, "batch_sampler") is not None
                    if not has_sampler:
                        shuf = get_kwarg(node, "shuffle")
                        shuf_disabled = (shuf is None) or is_bool_literal(shuf, False)
                        if shuf_disabled:
                            ds_node = node.args[0] if node.args else get_kwarg(node, "dataset")
                            ds_text = ast.unparse(ds_node) if ds_node is not None else ""
                            assign_target = ""
                            p = parent_map.get(node)
                            if isinstance(p, ast.Assign) and p.targets:
                                assign_target = ast.unparse(p.targets[0])
                            ds_is_train = has_any_token(ds_text, TRAIN_TOKENS)
                            target_is_train = has_any_token(assign_target, TRAIN_TOKENS)
                            target_is_pure_eval = has_any_token(assign_target, EVAL_TOKENS) and not target_is_train
                            if (ds_is_train or target_is_train) and not target_is_pure_eval:
                                detail = "explicitly sets `shuffle=False`" if shuf is not None else "omits `shuffle=True` (PyTorch defaults to False)"
                                add(
                                    "P0",
                                    "P0_PROBE_NO_SHUFFLE",
                                    node.lineno,
                                    f"Training/probe DataLoader {detail} without a sampler; risk of batch-order bias.",
                                )

                # Rule 4: fit / fit_transform on eval/test/mixed data (exempt X_train[valid_mask])
                if short in ("fit", "fit_transform"):
                    target_arg = node.args[0] if node.args else (get_kwarg(node, "X") or get_kwarg(node, "data"))
                    if target_arg is not None and not is_train_valid_mask_subscript(target_arg):
                        arg_text = ast.unparse(target_arg)
                        is_strict_test = has_any_token(arg_text, STRICT_TEST_TOKENS)
                        is_pure_eval = has_any_token(arg_text, EVAL_TOKENS) and not has_any_token(arg_text, TRAIN_TOKENS)
                        is_compound_with_eval = has_any_token(arg_text, EVAL_TOKENS) and not isinstance(target_arg, ast.Name)
                        if is_strict_test or is_pure_eval or is_compound_with_eval:
                            add(
                                "P0",
                                "P0_FIT_ON_EVAL_DATA",
                                node.lineno,
                                f"Calling `{short}()` on eval/test or mixed data `{arg_text}` risks statistical leakage; fit strictly on train split and transform eval.",
                            )

                # Rule 5: Random split on subject/patient/recording data
                if has_patient_hint and short in ("train_test_split", "KFold", "StratifiedKFold"):
                    if get_kwarg(node, "groups") is None:
                        add(
                            "WARN",
                            "WARN_RANDOM_SPLIT_PATIENT",
                            node.lineno,
                            f"File references subject/patient/recording IDs but uses `{short}` without groups; verify whether GroupKFold/StratifiedGroupKFold is required.",
                        )

                # Rule 6: Truncated CoT / Thinking budget <= 512 (supports both function and module top-level scope)
                for tok_key in ("max_tokens", "max_new_tokens", "max_completion_tokens"):
                    tk = get_kwarg(node, tok_key)
                    val = get_number(tk)
                    if val is not None and 0 < val <= 512:
                        scope_src = ast.unparse(sc) if sc is not tree else module_top_src
                        if COT_PATTERNS.search(scope_src):
                            add(
                                "P0",
                                "P0_TRUNCATED_COT_BUDGET",
                                node.lineno,
                                f"Thinking/CoT scope sets `{tok_key}={int(val)}` (<= 512), risking truncation artifacts disguised as model failure.",
                            )

            # Rule 7: Inverted LoRA scaling (r / alpha instead of alpha / r)
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
                left = ast.unparse(unwrap_numeric_cast(node.left)).lower()
                right = ast.unparse(unwrap_numeric_cast(node.right)).lower()
                left_is_r = bool(re.search(r"(?:^|\.)(?:lora_)?r(?:ank)?$", left))
                right_is_alpha = bool(re.search(r"(?:^|\.)(?:lora_)?alpha$", right))
                if left_is_r and right_is_alpha:
                    add(
                        "P0",
                        "P0_LORA_SCALE_INVERT",
                        getattr(node, "lineno", 1),
                        f"Likely inverted LoRA scaling `{ast.unparse(node)}` (standard scaling is `alpha / r`, not `r / alpha`).",
                    )

        for sc, lns in scope_adamw_calls.items():
            if sc in scope_grad_freeze or tree in scope_grad_freeze:
                for ln in lns:
                    add(
                        "P0",
                        "P0_ADAMW_FROZEN_DECAY",
                        ln,
                        "`AdamW` (weight_decay > 0) receives `.parameters()` while the same scope zeroes gradients with `.grad.zero_()`/`mul_(0)`; decoupled decay still shrinks frozen weights.",
                    )
        for cls_sc, lns in class_adamw_calls.items():
            if cls_sc in class_grad_freeze:
                for ln in lns:
                    add(
                        "P0",
                        "P0_ADAMW_FROZEN_DECAY",
                        ln,
                        "`AdamW` (weight_decay > 0) receives `.parameters()` in a class that freezes weights via `.grad.zero_()`/`mul_(0)`; decoupled decay still shrinks frozen weights.",
                    )

        # Rule 8: GPU-CPU sync (.item() / cuda.synchronize()) in no_grad/inference_mode loops
        # Supports BOTH `with no_grad(): for ...` AND `for ...: with no_grad(): ...`
        def scan_sync_calls(nodes_iter):
            for call in nodes_iter:
                if isinstance(call, ast.Call):
                    cn = get_call_name(call.func)
                    is_item_attr = isinstance(call.func, ast.Attribute) and call.func.attr == "item"
                    if is_item_attr or cn.endswith("cuda.synchronize"):
                        display_name = ".item" if is_item_attr else cn
                        add(
                            "WARN",
                            "WARN_EVAL_SYNC_ITEM",
                            getattr(call, "lineno", 1),
                            f"Calling `{display_name}()` inside a no_grad/eval loop forces GPU-CPU sync every step; accumulate on device and sync after the loop.",
                        )

        def check_no_grad_loops(body_nodes, already_in_loop=False):
            if already_in_loop:
                for sub in body_nodes:
                    scan_sync_calls(ast.walk(sub))
                return
            for sub in body_nodes:
                for inner in ast.walk(sub):
                    if isinstance(inner, (ast.For, ast.AsyncFor, ast.While)):
                        for stmt in inner.body:
                            scan_sync_calls(ast.walk(stmt))

        for node in ast.walk(tree):
            if isinstance(node, ast.With) and is_no_grad_with(node):
                check_no_grad_loops(node.body, already_in_loop=inside_loop(node))
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and has_no_grad_decorator(node):
                check_no_grad_loops(node.body, already_in_loop=False)

    # =========================================================================
    # CAUSAL / MINIMALISM AUDIT RULES (Rules 9-12)
    # =========================================================================
    if run_audit:
        is_loader_or_test_file = bool(LOADER_FILE_RE.search(relpath))

        def check_instance_compare(cmp_node, var_node, val_node, op):
            var_txt = ast.unparse(var_node)
            # 9a. Dataset/benchmark name branching inside Method code
            if isinstance(op, (ast.Eq, ast.NotEq, ast.In, ast.NotIn)) and has_any_token(var_txt, DATASET_VAR_TOKENS):
                has_str_const = (
                    (isinstance(val_node, ast.Constant) and isinstance(val_node.value, str) and len(val_node.value.strip()) > 0)
                    or (
                        isinstance(val_node, (ast.Set, ast.List, ast.Tuple))
                        and any(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in val_node.elts)
                    )
                )
                if has_str_const:
                    add(
                        "WARN",
                        "WARN_HARDCODED_INSTANCE",
                        getattr(cmp_node, "lineno", 1),
                        f"Dataset-specific branching `{ast.unparse(cmp_node)}` inside method code; avoid per-dataset recipes in core Method logic.",
                    )
                    return True

            # 9b. Specific interior layer/block/head index hardcoded in Method code (exempt 0, 1, -1)
            if isinstance(op, (ast.Eq, ast.In)) and is_layer_index_var(var_txt):
                bad_indices = []
                if isinstance(val_node, ast.Constant) and isinstance(val_node.value, int) and not isinstance(val_node.value, bool):
                    if val_node.value >= 2:
                        bad_indices.append(val_node.value)
                elif isinstance(val_node, (ast.Set, ast.List, ast.Tuple)):
                    for e in val_node.elts:
                        if isinstance(e, ast.Constant) and isinstance(e.value, int) and not isinstance(e.value, bool) and e.value >= 2:
                            bad_indices.append(e.value)
                if bad_indices:
                    add(
                        "WARN",
                        "WARN_HARDCODED_INSTANCE",
                        getattr(cmp_node, "lineno", 1),
                        f"Hardcoded layer/block/head index `{ast.unparse(cmp_node)}` inside Method code. Keep instance-specific indices in Analysis; use adaptive criteria in Method.",
                    )
                    return True
            return False

        # Track sequential `loss += term` patchwork accumulation per function scope
        aug_loss_counts = {}

        for node in ast.walk(tree):
            fn = enclosing_func(node)
            fn_name = fn.name if fn else ""
            cls = enclosing_class(node)
            in_nn_module = is_nn_module_class(cls)
            in_method_scope = in_nn_module or bool(METHOD_FUNC_RE.search(fn_name))

            # Rule 9: Instance-hardcoding inside Method code (symmetric comparison support)
            if not is_loader_or_test_file and not LOADER_FUNC_RE.search(fn_name) and in_method_scope:
                if isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
                    op = node.ops[0]
                    right = node.comparators[0]
                    if not check_instance_compare(node, node.left, right, op):
                        if isinstance(op, (ast.Eq, ast.NotEq)):
                            check_instance_compare(node, right, node.left, op)

            # Rule 10: Unexplained empirical magic float constants in Method/Loss code
            # Supports negative floats (-0.37) and reversed comparisons (0.73 < score)
            if not is_loader_or_test_file and in_method_scope:
                if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
                    for side in (node.left, node.right):
                        if is_float_literal_node(side):
                            num = get_number(side)
                            if num is not None and is_magic_empirical_float(num):
                                add(
                                    "WARN",
                                    "WARN_MAGIC_CONSTANT",
                                    getattr(node, "lineno", 1),
                                    f"Unexplained empirical constant `{num}` in `{ast.unparse(node)}`. Replace magic multipliers with intrinsic statistics or expose an isolated no-calibration control.",
                                )
                                break
                elif isinstance(node, ast.Compare) and len(node.comparators) == 1:
                    pairs = [(node.left, node.comparators[0]), (node.comparators[0], node.left)]
                    for var_side, num_side in pairs:
                        if is_float_literal_node(num_side):
                            left_toks = set(split_ident_tokens(ast.unparse(var_side)))
                            if not (left_toks & EPS_NAMES):
                                num = get_number(num_side)
                                if num is not None and is_magic_empirical_float(num):
                                    add(
                                        "WARN",
                                        "WARN_MAGIC_CONSTANT",
                                        getattr(node, "lineno", 1),
                                        f"Unexplained empirical threshold `{num}` in `{ast.unparse(node)}`. Verify whether an adaptive or distribution-derived criterion can replace it.",
                                    )
                                    break

            # Rule 11: Patchwork loss stacking (>= 4 additive terms via Assign, AnnAssign, or sequential +=)
            if not is_loader_or_test_file:
                if isinstance(node, ast.Assign) and len(node.targets) == 1:
                    tgt = ast.unparse(node.targets[0])
                    if LOSS_TARGET_RE.search(tgt):
                        terms = [t for t in flatten_additive_terms(node.value) if get_number(t) is None]
                        if len(terms) >= 4:
                            add(
                                "WARN",
                                "WARN_PATCHWORK_LOSS",
                                getattr(node, "lineno", 1),
                                f"Loss assignment `{tgt}` stacks {len(terms)} additive terms in one expression. Enforce one-component-per-failure-mode and replacement selection.",
                            )
                elif isinstance(node, ast.AnnAssign) and node.value is not None:
                    tgt = ast.unparse(node.target)
                    if LOSS_TARGET_RE.search(tgt):
                        terms = [t for t in flatten_additive_terms(node.value) if get_number(t) is None]
                        if len(terms) >= 4:
                            add(
                                "WARN",
                                "WARN_PATCHWORK_LOSS",
                                getattr(node, "lineno", 1),
                                f"Loss assignment `{tgt}` stacks {len(terms)} additive terms in one expression. Enforce one-component-per-failure-mode and replacement selection.",
                            )
                elif isinstance(node, ast.AugAssign) and isinstance(node.op, ast.Add):
                    tgt = ast.unparse(node.target)
                    if LOSS_TARGET_RE.search(tgt):
                        key = (enclosing_scope(node), tgt)
                        aug_loss_counts.setdefault(key, []).append(getattr(node, "lineno", 1))

        for (_, tgt), lns in aug_loss_counts.items():
            if len(lns) >= 3:
                add(
                    "WARN",
                    "WARN_PATCHWORK_LOSS",
                    lns[-1],
                    f"Loss variable `{tgt}` accumulates {len(lns) + 1}+ additive terms via sequential `+=`. Enforce one-component-per-failure-mode and replacement selection.",
                )

        # Rule 12: Heavy diagnostic hooks/dumps wired inside standard eval loops (supports outer loops & @torch.no_grad)
        def scan_diag_calls(nodes_iter):
            for call in nodes_iter:
                if not isinstance(call, ast.Call):
                    continue
                cn = get_call_name(call.func)
                short = cn.split(".")[-1]
                if (
                    cn.endswith("torch.save")
                    or cn.endswith("np.save")
                    or cn.endswith("np.savez")
                    or cn.endswith("np.savez_compressed")
                    or cn.endswith("numpy.save")
                    or cn.endswith("numpy.savez")
                    or cn.endswith("numpy.savez_compressed")
                    or cn.endswith("pickle.dump")
                    or short in ("register_forward_hook", "register_full_backward_hook", "register_backward_hook")
                ):
                    add(
                        "WARN",
                        "WARN_DIAGNOSTIC_IN_EVAL",
                        getattr(call, "lineno", 1),
                        f"Heavy diagnostic I/O or hook (`{cn}`) inside evaluation loop. Decouple fine-grained diagnostics onto lightweight representative tasks and keep full benchmarks pure.",
                    )
                for kw_name in ("output_attentions", "output_hidden_states"):
                    kw_val = get_kwarg(call, kw_name)
                    if is_bool_literal(kw_val, True):
                        add(
                            "WARN",
                            "WARN_DIAGNOSTIC_IN_EVAL",
                            getattr(call, "lineno", 1),
                            f"`{kw_name}=True` inside evaluation loop adds heavy diagnostic overhead. Decouple diagnostics from clean benchmark evaluation.",
                        )

        def check_diag_in_eval(body_nodes, func_name="", already_in_loop=False):
            if DIAG_FUNC_RE.search(func_name):
                return
            if already_in_loop:
                for sub in body_nodes:
                    scan_diag_calls(ast.walk(sub))
                return
            for sub in body_nodes:
                for inner in ast.walk(sub):
                    if isinstance(inner, (ast.For, ast.AsyncFor, ast.While)):
                        for stmt in inner.body:
                            scan_diag_calls(ast.walk(stmt))

        if not is_loader_or_test_file and not DIAG_FUNC_RE.search(relpath):
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if EVAL_FUNC_RE.search(node.name) or has_no_grad_decorator(node):
                        check_diag_in_eval(node.body, node.name, already_in_loop=False)
                elif isinstance(node, ast.With) and is_no_grad_with(node):
                    encl = enclosing_func(node)
                    check_diag_in_eval(node.body, encl.name if encl else "", already_in_loop=inside_loop(node))

    return findings, None


def is_link_or_junction(p: str) -> bool:
    if os.path.islink(p):
        return True
    isj = getattr(os.path, "isjunction", None)
    if callable(isj):
        try:
            if isj(p):
                return True
        except OSError:
            pass
    return False


def collect_py_files(root_dir: str):
    out = []
    visited_realdirs = set()
    root_real = os.path.realpath(root_dir)
    visited_realdirs.add(root_real.lower() if os.name == "nt" else root_real)

    for cur_root, dirs, files in os.walk(root_dir, followlinks=False):
        safe_dirs = []
        for d in sorted(dirs):
            if d in SKIP_DIRS or d.startswith("."):
                continue
            full_d = os.path.join(cur_root, d)
            if is_link_or_junction(full_d):
                continue
            real_d = os.path.realpath(full_d)
            key = real_d.lower() if os.name == "nt" else real_d
            if key in visited_realdirs:
                continue
            visited_realdirs.add(key)
            safe_dirs.append(d)
        dirs[:] = safe_dirs

        for fn in sorted(files):
            if fn.endswith(".py"):
                full = os.path.join(cur_root, fn)
                if is_link_or_junction(full):
                    continue
                rel = os.path.relpath(full, root_dir).replace("\\", "/")
                out.append((full, rel))
                if len(out) >= MAX_FILES:
                    return out, True
    return out, False


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing target root"}))
        sys.exit(2)

    root_dir = os.path.abspath(sys.argv[1])
    mode = "all"
    use_stdin = False
    i = 2
    while i < len(sys.argv):
        arg = sys.argv[i]
        if arg == "--stdin-config":
            use_stdin = True
        elif arg == "--mode" and i + 1 < len(sys.argv):
            mode = sys.argv[i + 1].strip().lower()
            i += 1
        i += 1

    if mode not in ("preflight", "audit", "all"):
        print(json.dumps({"ok": False, "error": f"invalid mode: {mode}"}))
        sys.exit(2)

    payload = {}
    if use_stdin:
        try:
            raw = sys.stdin.read()
            if raw.strip():
                payload = json.loads(raw)
        except Exception:
            payload = {}

    sealed_evals = payload.get("sealedEval", []) or []
    raw_lic_rules = payload.get("licenseRules", []) or []
    license_rules = []
    for r in raw_lic_rules:
        for pat in r.get("forbiddenPatterns", []) or []:
            try:
                license_rules.append(
                    {
                        "backbone": r.get("backbone", ""),
                        "licenseName": r.get("licenseName", ""),
                        "reason": r.get("reason", ""),
                        "compiled": re.compile(pat, re.IGNORECASE),
                    }
                )
            except re.error:
                pass

    py_files, truncated = collect_py_files(root_dir)
    all_findings = []
    errors = []

    for full, rel in py_files:
        f_list, err = scan_file(full, rel, sealed_evals, license_rules, mode=mode)
        all_findings.extend(f_list)
        if err:
            errors.append(err)

    print(
        json.dumps(
            {
                "ok": True,
                "mode": mode,
                "scannedFiles": len(py_files),
                "truncated": truncated,
                "findings": all_findings,
                "errors": errors,
            }
        )
    )


if __name__ == "__main__":
    main()
