"""Matching logic for Lost and Found reports."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any


STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "black", "blue", "brown", "case", "cased", "color", "with",
    "for", "from", "found", "i", "in", "is", "it", "its", "item", "like", "lost", "my", "of", "on",
    "or", "red", "white", "the", "this", "that", "to", "was", "were", "with", "without", "has", "have",
    "had", "phone", "bag", "item", "please", "someone", "reported",
}

# Color synonyms to improve matching
COLOR_ALIASES = {
    "navy": "blue", "navyblue": "blue",
    "sky": "blue", "lightblue": "blue",
    "darkblue": "blue",
    "crimson": "red", "maroon": "red",
    "pink": "pink",
    "gray": "gray", "grey": "gray",
    "black": "black", "blk": "black",
    "white": "white", "wht": "white",
    "green": "green", "emerald": "green",
    "yellow": "yellow", "gold": "yellow",
    "purple": "purple", "violet": "purple",
    "brown": "brown", "tan": "brown",
}


def normalize_text(text: str) -> str:
    if not text:
        return ""
    text = text.lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def tokenize(text: str) -> set[str]:
    normalized = normalize_text(text)
    if not normalized:
        return set()
    tokens = {t for t in normalized.split() if len(t) >= 2 and t not in STOPWORDS}
    return tokens


def token_similarity(a: str, b: str) -> float:
    ta, tb = tokenize(a), tokenize(b)
    if not ta and not tb:
        return 1.0 if normalize_text(a) == normalize_text(b) else 0.0
    if not ta or not tb:
        return 0.0
    inter = len(ta & tb)
    union = len(ta | tb)
    return inter / union if union > 0 else 0.0


def fuzzy_similarity(a: str, b: str) -> float:
    na, nb = normalize_text(a), normalize_text(b)
    if not na and not nb:
        return 1.0
    if not na or not nb:
        return 0.0
    return SequenceMatcher(None, na, nb).ratio()


def color_key(c: str) -> str:
    if not c:
        return ""
    k = normalize_text(c).replace(" ", "")
    return COLOR_ALIASES.get(k, k)


def compute_match(lost: dict[str, Any], found: dict[str, Any]) -> dict[str, Any] | None:
    """
    Compute match score between a lost report (dict) and a found report (dict).
    Returns None if below threshold or clearly incompatible.
    """
    reasons: list[str] = []
    score = 0.0

    # Item name similarity (important)
    name_sim = max(token_similarity(str(lost.get("item_name") or ""), str(found.get("item_name") or "")),
                   fuzzy_similarity(str(lost.get("item_name") or ""), str(found.get("item_name") or "")))
    if name_sim >= 0.35:
        score += name_sim * 30.0
        reasons.append("item name")
    elif name_sim >= 0.18:
        score += name_sim * 18.0
        reasons.append("item name (partial)")

    # Description similarity
    desc_sim = max(token_similarity(str(lost.get("description") or ""), str(found.get("description") or "")),
                   fuzzy_similarity(str(lost.get("description") or ""), str(found.get("description") or "")))
    if desc_sim >= 0.30:
        score += desc_sim * 22.0
        reasons.append("description")
    elif desc_sim >= 0.15:
        score += desc_sim * 12.0
        reasons.append("description (partial)")

    # Category match
    cat_l = normalize_text(str(lost.get("category") or ""))
    cat_f = normalize_text(str(found.get("category") or ""))
    if cat_l and cat_f:
        if cat_l == cat_f:
            score += 10.0
            reasons.append("category")
        else:
            cat_sim = fuzzy_similarity(cat_l, cat_f)
            if cat_sim >= 0.7:
                score += 5.0
                reasons.append("category (similar)")

    # Color match
    cl, cf = color_key(str(lost.get("color") or "")), color_key(str(found.get("color") or ""))
    if cl and cf:
        if cl == cf:
            score += 14.0
            reasons.append("color")
        elif cl in cf or cf in cl:
            score += 8.0
            reasons.append("color (similar)")
        else:
            # conflicting color -> penalize
            score -= 8.0

    # Brand/model
    bl, bf = normalize_text(str(lost.get("brand") or "")), normalize_text(str(found.get("brand") or ""))
    if bl and bf:
        if bl == bf:
            score += 14.0
            reasons.append("brand/model")
        else:
            bsim = max(token_similarity(bl, bf), fuzzy_similarity(bl, bf))
            if bsim >= 0.6:
                score += 7.0
                reasons.append("brand/model (similar)")

    # Location: area + detail
    la_l, la_f = normalize_text(str(lost.get("location_area") or "")), normalize_text(str(found.get("location_area") or ""))
    if la_l and la_f:
        if la_l == la_f:
            score += 6.0
            reasons.append("location area")
        else:
            if fuzzy_similarity(la_l, la_f) >= 0.6:
                score += 3.0
                reasons.append("location area (similar)")

    ld_l, ld_f = normalize_text(str(lost.get("location_detail") or "")), normalize_text(str(found.get("location_detail") or ""))
    if ld_l and ld_f:
        ldsim = max(token_similarity(ld_l, ld_f), fuzzy_similarity(ld_l, ld_f))
        if ldsim >= 0.45:
            score += 6.0
            reasons.append("location details")

    # Date closeness (within 14 days)
    try:
        from datetime import date
        dl = date.fromisoformat(str(lost.get("event_date") or ""))
        df = date.fromisoformat(str(found.get("event_date") or ""))
        delta = abs((dl - df).days)
        if delta == 0:
            score += 8.0
            reasons.append("same date")
        elif delta <= 3:
            score += 6.0
            reasons.append("nearby date")
        elif delta <= 7:
            score += 4.0
            reasons.append("close date")
        elif delta <= 14:
            score += 2.0
        else:
            score -= 2.0
    except Exception:
        pass

    # Unique mark can be strong signal
    um_l = normalize_text(str(lost.get("unique_mark") or ""))
    um_f = normalize_text(str(found.get("unique_mark") or ""))
    if um_l and um_f:
        if um_l == um_f or (um_l in um_f or um_f in um_l):
            score += 18.0
            reasons.append("unique mark")

    score = max(0.0, min(100.0, round(score, 1)))

    if score < 35.0:
        return None

    # Deduplicate reasons preserving order
    seen = set()
    unique_reasons = []
    for r in reasons:
        if r not in seen:
            seen.add(r)
            unique_reasons.append(r)

    return {
        "confidence": score,
        "reasons": ", ".join(unique_reasons) if unique_reasons else "similar details",
    }
