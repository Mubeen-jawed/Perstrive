#!/usr/bin/env python3
"""
Standalone Meta Graph API refresher for the Perstrive dashboard.

No Claude Code / MCP dependency — talks to the Meta Marketing API directly
using a long-lived System User access token. Meant to run on a schedule
(systemd timer / cron) on the VPS.

Env vars (see .env.example):
  META_ACCESS_TOKEN   required — System User token with ads_read
  META_API_VERSION    optional — default v21.0
  BASE_DIR            optional — default the parent of this script's dir
"""
import json
import os
import sys
import time
import urllib.request
import urllib.parse
import urllib.error
from datetime import datetime, timedelta, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.environ.get("BASE_DIR", os.path.dirname(SCRIPT_DIR))
CONFIG_PATH = os.path.join(BASE_DIR, "config", "accounts.json")
DATA_DIR = os.path.join(BASE_DIR, "data")

TOKEN = os.environ.get("META_ACCESS_TOKEN")
API_VERSION = os.environ.get("META_API_VERSION", "v21.0")
GRAPH_BASE = f"https://graph.facebook.com/{API_VERSION}"

PRIORITY_ACTIONS = [
    "onsite_web_lead",
    "offsite_conversion.fb_pixel_lead",
    "onsite_conversion.lead_grouped",
    "lead",
    "purchase",
]

DAILY_WINDOW_DAYS = 30
MAX_RETRIES = 4


def log(msg):
    print(f"[{datetime.now(timezone.utc).isoformat()}] {msg}", flush=True)


def api_get(path, params):
    if not TOKEN:
        raise RuntimeError("META_ACCESS_TOKEN is not set")
    params = dict(params)
    params["access_token"] = TOKEN
    url = f"{GRAPH_BASE}/{path}?{urllib.parse.urlencode(params)}"
    last_err = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            with urllib.request.urlopen(url, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace")
            last_err = f"HTTP {e.code}: {body}"
            try:
                err_json = json.loads(body)
                code = err_json.get("error", {}).get("code")
            except Exception:
                code = None
            # Rate limit codes: 4, 17, 32, 613 -> backoff and retry
            if code in (4, 17, 32, 613) and attempt < MAX_RETRIES:
                sleep_s = 5 * attempt
                log(f"Rate limited (code {code}), retrying in {sleep_s}s...")
                time.sleep(sleep_s)
                continue
            raise RuntimeError(last_err)
        except urllib.error.URLError as e:
            last_err = str(e)
            if attempt < MAX_RETRIES:
                time.sleep(5 * attempt)
                continue
            raise RuntimeError(last_err)
    raise RuntimeError(last_err)


def extract_conversions(actions):
    if not actions:
        return None
    by_type = {a["action_type"]: float(a["value"]) for a in actions if "action_type" in a and "value" in a}
    for t in PRIORITY_ACTIONS:
        if t in by_type:
            return by_type[t]
    return None


FIELDS = "spend,impressions,clicks,reach,frequency,cpm,cpc,ctr,actions"


def fetch_window(act_id, since, until):
    data = api_get(
        f"{act_id}/insights",
        {
            "level": "account",
            "fields": FIELDS,
            "time_range": json.dumps({"since": since, "until": until}),
        },
    )
    rows = data.get("data", [])
    if not rows:
        return {
            "spend": 0.0, "impressions": 0, "clicks": 0, "reach": 0,
            "frequency": None, "cpm": 0.0, "cpc": 0.0, "ctr": 0.0, "conversions": None,
        }
    r = rows[0]
    conversions = extract_conversions(r.get("actions"))
    return {
        "spend": float(r.get("spend", 0) or 0),
        "impressions": int(float(r.get("impressions", 0) or 0)),
        "clicks": int(float(r.get("clicks", 0) or 0)),
        "reach": int(float(r.get("reach", 0) or 0)),
        "frequency": float(r["frequency"]) if r.get("frequency") not in (None, "") else None,
        "cpm": float(r.get("cpm", 0) or 0),
        "cpc": float(r.get("cpc", 0) or 0),
        "ctr": float(r.get("ctr", 0) or 0),
        "conversions": conversions,
    }


def fetch_daily(act_id, since, until):
    data = api_get(
        f"{act_id}/insights",
        {
            "level": "account",
            "fields": FIELDS,
            "time_range": json.dumps({"since": since, "until": until}),
            "time_increment": 1,
        },
    )
    days = []
    for r in data.get("data", []):
        conversions = extract_conversions(r.get("actions"))
        days.append({
            "date": r["date_start"],
            "spend": float(r.get("spend", 0) or 0),
            "impressions": int(float(r.get("impressions", 0) or 0)),
            "clicks": int(float(r.get("clicks", 0) or 0)),
            "reach": int(float(r.get("reach", 0) or 0)),
            "cpm": float(r.get("cpm", 0) or 0),
            "cpc": float(r.get("cpc", 0) or 0),
            "ctr": float(r.get("ctr", 0) or 0),
            "conversions": conversions,
        })
    days.sort(key=lambda d: d["date"])
    return days


def pct_change(cur, prior):
    if prior is None or prior == 0 or cur is None:
        return None
    return (cur - prior) / prior * 100


def load_history(path):
    if not os.path.exists(path):
        return []
    out = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    return out


def write_json_atomic(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=2)
    os.replace(tmp, path)


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    cfg = json.load(open(CONFIG_PATH))
    defaults = cfg["defaults"]
    accounts_cfg = cfg["accounts"]

    now = datetime.now(timezone.utc)
    today = now.date()
    cur_since = (today - timedelta(days=7)).isoformat()
    cur_until = (today - timedelta(days=1)).isoformat()
    prior_since = (today - timedelta(days=14)).isoformat()
    prior_until = (today - timedelta(days=8)).isoformat()
    daily_since = (today - timedelta(days=DAILY_WINDOW_DAYS)).isoformat()
    daily_until = (today - timedelta(days=1)).isoformat()

    history_path = os.path.join(DATA_DIR, "history.jsonl")
    existing_history = load_history(history_path)

    latest_accounts = []
    daily_out = {}
    summary_out = {}
    new_history_lines = []

    for acc in accounts_cfg:
        act_id = acc["id"]
        name = acc["name"]
        spike_mult = acc.get("spike_multiplier", defaults["spike_multiplier"])
        min_spend_guard = acc.get("min_spend_guard", defaults["min_spend_guard"])
        baseline_window = defaults.get("baseline_window", 5)
        baseline_min_samples = defaults.get("baseline_min_samples", 2)

        try:
            cur = fetch_window(act_id, cur_since, cur_until)
        except Exception as e:
            log(f"ERROR fetching current window for {name} ({act_id}): {e}")
            continue

        try:
            prior = fetch_window(act_id, prior_since, prior_until)
        except Exception as e:
            log(f"WARN fetching prior window for {name} ({act_id}): {e}")
            prior = {"spend": None, "impressions": None, "clicks": None, "reach": None,
                     "cpm": None, "cpc": None, "ctr": None, "conversions": None}

        try:
            days = fetch_daily(act_id, daily_since, daily_until)
        except Exception as e:
            log(f"WARN fetching daily data for {name} ({act_id}): {e}")
            days = []

        cost_per_result = (cur["spend"] / cur["conversions"]) if cur["conversions"] else None
        prior_cpl = (prior["spend"] / prior["conversions"]) if prior.get("conversions") else None

        # --- Baseline / spike detection ---
        acc_hist = [h for h in existing_history if h.get("id") == act_id]
        acc_hist.sort(key=lambda h: h.get("timestamp", ""))
        baseline_samples = acc_hist[-baseline_window:] if baseline_window else acc_hist
        baseline_established = len(baseline_samples) >= baseline_min_samples

        spike_metrics = []
        below_min = cur["spend"] < min_spend_guard
        if baseline_established and not below_min:
            for metric_key, cur_val in (("cpm", cur["cpm"]), ("cpc", cur["cpc"]), ("cost_per_result", cost_per_result)):
                vals = [s.get(metric_key) for s in baseline_samples if s.get(metric_key) is not None]
                if not vals or cur_val is None:
                    continue
                baseline_val = sum(vals) / len(vals)
                if baseline_val > 0 and cur_val > baseline_val * spike_mult:
                    spike_metrics.append(metric_key)

        timestamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        entry = {
            "id": act_id, "name": name, "timestamp": timestamp, "window": "last_7d",
            "spend": round(cur["spend"], 4), "impressions": cur["impressions"], "clicks": cur["clicks"],
            "ctr": round(cur["ctr"], 4), "cpc": round(cur["cpc"], 4), "cpm": round(cur["cpm"], 4),
            "reach": cur["reach"], "frequency": cur["frequency"],
            "conversions": cur["conversions"], "cost_per_result": round(cost_per_result, 4) if cost_per_result else None,
            "below_min_spend_guard": below_min,
            "spike": {"active": len(spike_metrics) > 0, "metrics": spike_metrics},
            "baseline_established": baseline_established,
        }
        latest_accounts.append(entry)
        new_history_lines.append(json.dumps(entry))

        daily_out[act_id] = {"name": name, "days": days}

        summary_out[act_id] = {
            "name": name,
            "current": {
                "spend": cur["spend"], "impressions": cur["impressions"], "clicks": cur["clicks"],
                "reach": cur["reach"], "conversions": cur["conversions"], "cpm": cur["cpm"], "cpc": cur["cpc"],
                "cpl": cost_per_result, "ctr": cur["ctr"], "frequency": cur["frequency"],
            },
            "prior": {
                "spend": prior.get("spend"), "impressions": prior.get("impressions"), "clicks": prior.get("clicks"),
                "reach": prior.get("reach"), "conversions": prior.get("conversions"), "cpm": prior.get("cpm"),
                "cpc": prior.get("cpc"), "cpl": prior_cpl, "ctr": prior.get("ctr"),
            },
            "changes": {
                "spend": pct_change(cur["spend"], prior.get("spend")),
                "impressions": pct_change(cur["impressions"], prior.get("impressions")),
                "clicks": pct_change(cur["clicks"], prior.get("clicks")),
                "reach": pct_change(cur["reach"], prior.get("reach")),
                "conversions": pct_change(cur["conversions"], prior.get("conversions")),
                "cpm": pct_change(cur["cpm"], prior.get("cpm")),
                "cpc": pct_change(cur["cpc"], prior.get("cpc")),
                "cpl": pct_change(cost_per_result, prior_cpl),
            },
        }

        log(f"OK {name} ({act_id}): spend={cur['spend']:.2f} conv={cur['conversions']}")

    write_json_atomic(os.path.join(DATA_DIR, "latest.json"), {
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "window": "last_7d",
        "accounts": latest_accounts,
    })
    write_json_atomic(os.path.join(DATA_DIR, "daily.json"), daily_out)
    write_json_atomic(os.path.join(DATA_DIR, "summary.json"), summary_out)

    with open(history_path, "a") as f:
        for line in new_history_lines:
            f.write(line + "\n")

    log(f"Done. {len(latest_accounts)}/{len(accounts_cfg)} accounts refreshed.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FATAL: {e}")
        sys.exit(1)
