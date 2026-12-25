"""The 3 custom tools. The LLM decides when to call them; this code does the work."""
import json
import os
import re
import xml.etree.ElementTree as ET
from datetime import date, datetime, time, timedelta, timezone
from email.utils import parsedate_to_datetime
from zoneinfo import ZoneInfo

import httpx
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

IST = ZoneInfo("Asia/Kolkata")
MARKET_CLOSE = time(15, 30)
NSE_URL = "https://mcp.nseindia.in/bhavcopy/cm/mcp"
GNEWS_URL = "https://gnews.io/api/v4/search"
GOOGLE_NEWS_URL = "https://news.google.com/rss/search"


class ToolError(Exception):
    """An error message written for the LLM: what went wrong and what to do next."""


class Session:
    """What the tools remember during one question, so the LLM never has to copy dates or links."""

    def __init__(self):
        self.prices = {}    # symbol -> [{"date", "close", "change_pct"}], oldest first
        self.articles = {}  # "n1" -> {"id", "published", "title", "source", "url"}
        self.links = {}     # (symbol, article id) -> matched row


# ---------------------------------------------------------------- Tool 1

async def get_price_moves(session, symbol, days=30):
    symbol = symbol.strip().upper()
    days = min(max(int(days), 5), 30)

    raw = await call_nse("get_stock_history", {"symbol": symbol, "months": 2, "endDate": "today"})
    bars = read_bars(raw)
    if not bars:
        matches = await call_nse("search_symbols", {"query": symbol})
        raise ToolError(
            f"No NSE prices found for '{symbol}'. Use the exact NSE ticker, for example INFY for Infosys. "
            f"NSE symbol search returned: {shorten(matches)}"
        )

    rows = []
    for previous, current in zip(bars, bars[1:]):
        change = (current["close"] / previous["close"] - 1) * 100
        rows.append({**current, "change_pct": round(change, 2)})

    start = (datetime.now(IST).date() - timedelta(days=days)).isoformat()
    rows = [r for r in rows if r["date"] >= start]
    if not rows:
        raise ToolError(f"'{symbol}' has no trading days since {start}. It may be suspended. Try another symbol.")
    session.prices[symbol] = rows

    result = {
        "symbol": symbol,
        "from": rows[0]["date"],
        "to": rows[-1]["date"],
        "trading_days": len(rows),
        "biggest_moves": sorted(rows, key=lambda r: -abs(r["change_pct"]))[:5],
    }
    if any(abs(r["change_pct"]) > 25 for r in rows):
        result["warning"] = "A move above 25% may be a split or bonus issue. NSE prices are not adjusted for these."
    return result


# ---------------------------------------------------------------- Tool 2

async def search_stock_news(session, company, from_date, to_date):
    start, end = parse_day(from_date), parse_day(to_date)
    if not start or not end:
        raise ToolError("Dates must look like 2026-12-05. Send from_date and to_date in that format.")
    if start > end:
        raise ToolError(f"from_date {start} is after to_date {end}. Swap them.")

    found = await (gnews if os.getenv("GNEWS_API_KEY") else google_news)(company, start, end)
    results = []
    for article in found:
        if not start <= article["published"].date() <= end:
            continue
        known = next((a for a in session.articles.values() if a["title"] == article["title"]), None)
        if not known:
            known = {"id": f"n{len(session.articles) + 1}", **article}
            session.articles[known["id"]] = known
        if known not in results:
            results.append(known)
        if len(results) == 6:
            break

    if not results:
        raise ToolError(
            f"No news for '{company}' from {start} to {end}. "
            "Widen the range by 2 days each side, or use a shorter company name."
        )
    return {"articles": [
        {"id": a["id"], "published_ist": a["published"].strftime("%Y-%m-%d %H:%M"),
         "title": a["title"], "source": a["source"]}
        for a in results
    ]}


# ---------------------------------------------------------------- Tool 3

async def link_news_to_prices(session, symbol, article_ids):
    symbol = symbol.strip().upper()
    rows = session.prices.get(symbol)
    if not rows:
        raise ToolError(f"No price data loaded for '{symbol}'. Call get_price_moves with this symbol first.")
    unknown = [i for i in article_ids if i not in session.articles]
    if unknown or not article_ids:
        raise ToolError(
            f"Unknown article ids: {unknown}. Use ids returned by search_stock_news: {list(session.articles)}"
        )

    linked, skipped = [], []
    for article_id in article_ids:
        article = session.articles[article_id]
        published = article["published"]
        # News after the market closes can only affect the next trading day.
        effective = published.date() + timedelta(days=published.time() > MARKET_CLOSE)
        if effective.isoformat() < rows[0]["date"]:
            skipped.append({"id": article_id, "reason": "published before the price window"})
            continue
        row = next((r for r in rows if r["date"] >= effective.isoformat()), None)
        if row is None:
            skipped.append({"id": article_id, "reason": "no trading day after this news yet"})
            continue
        match = {
            "id": article_id,
            "title": article["title"],
            "published_ist": published.strftime("%Y-%m-%d %H:%M"),
            "trading_day": row["date"],
            "change_pct": row["change_pct"],
        }
        if row["date"] != published.date().isoformat():
            after_close = published.time() > MARKET_CLOSE
            match["moved_because"] = "published after the 3:30 pm close" if after_close else "market was closed that day"
        session.links[(symbol, article_id)] = {**match, "source": article["source"], "url": article["url"]}
        linked.append(match)
    return {"symbol": symbol, "linked": linked, "skipped": skipped}


# ---------------------------------------------------------------- Schemas the LLM sees

def schema(name, description, properties, required):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties, "required": required},
    }}


TOOLS = {f.__name__: f for f in (get_price_moves, search_stock_news, link_news_to_prices)}

SCHEMAS = [
    schema(
        "get_price_moves",
        "Get daily closing prices for one NSE stock and calculate each day's % change. "
        "Returns the 5 biggest moves. Call this first.",
        {"symbol": {"type": "string", "description": "NSE ticker in capitals, e.g. INFY, RELIANCE, HDFCBANK"},
         "days": {"type": "integer", "description": "Calendar days to look back, 5 to 30. Default 30."}},
        ["symbol"],
    ),
    schema(
        "search_stock_news",
        "Find news headlines about a company between two dates. Returns up to 6 articles, each with an id. "
        "Search a narrow range (2 to 4 days) around a big price move.",
        {"company": {"type": "string", "description": "Company name as used in the news, e.g. Infosys"},
         "from_date": {"type": "string", "description": "First day, YYYY-MM-DD"},
         "to_date": {"type": "string", "description": "Last day, YYYY-MM-DD"}},
        ["company", "from_date", "to_date"],
    ),
    schema(
        "link_news_to_prices",
        "Match articles to the trading day they could affect and that day's % price change. "
        "Handles weekends, holidays and news after market close. Never match dates yourself; use this tool.",
        {"symbol": {"type": "string", "description": "NSE ticker already loaded with get_price_moves"},
         "article_ids": {"type": "array", "items": {"type": "string"},
                         "description": "Ids from search_stock_news, e.g. [\"n1\", \"n4\"]"}},
        ["symbol", "article_ids"],
    ),
]


# ---------------------------------------------------------------- NSE helpers

async def call_nse(tool, arguments):
    """Call one tool on NSE's official MCP server and return its JSON."""
    try:
        # NSE does not support the optional "close session" request, so it is turned off.
        transport = streamable_http_client(NSE_URL, terminate_on_close=False)
        async with Client(transport, mode="legacy", read_timeout_seconds=30, validate_tool_results=False) as nse:
            result = await nse.call_tool(tool, arguments)
    except Exception as error:
        raise ToolError(f"Could not reach the NSE server ({root_cause(error)}). Try once more, then stop.")
    text = "\n".join(c.text for c in result.content if c.type == "text")
    try:
        return json.loads(text)
    except ValueError:
        return result.structured_content or text


def read_bars(data):
    """Find the daily rows in NSE's reply. Field names are matched loosely in case NSE renames them."""
    for rows in find_tables(data):
        bars = {}
        for row in rows:
            keys = {re.sub(r"[^a-z]", "", k.lower()): v for k, v in row.items()}
            day = next((parse_day(v) for k, v in keys.items() if "date" in k or "timestamp" in k), None)
            close = keys.get("close") or next(
                (v for k, v in keys.items() if ("clos" in k or "cls" in k) and not k.startswith("pr")), None)
            try:
                close = float(str(close).replace(",", ""))
            except ValueError:
                continue
            if day and close > 0:
                bars[day.isoformat()] = {"date": day.isoformat(), "close": close}
        if bars:
            return [bars[d] for d in sorted(bars)]
    return []


def find_tables(data):
    """Yield every list of dictionaries inside nested JSON."""
    if isinstance(data, list):
        if data and all(isinstance(x, dict) for x in data):
            yield data
        for item in data:
            yield from find_tables(item)
    elif isinstance(data, dict):
        for value in data.values():
            yield from find_tables(value)


# ---------------------------------------------------------------- News helpers

async def google_news(company, start, end):
    query = f'"{company}" share after:{start} before:{end + timedelta(days=1)}'
    response = await fetch(GOOGLE_NEWS_URL, {"q": query, "hl": "en-IN", "gl": "IN", "ceid": "IN:en"})
    try:
        items = ET.fromstring(response.content).iter("item")
    except ET.ParseError:
        raise ToolError("The news feed sent an unreadable reply. Try the same search once more.")
    articles = []
    for item in items:
        source = item.findtext("source") or "Unknown"
        articles.append({
            "published": parsedate_to_datetime(item.findtext("pubDate")).astimezone(IST),
            "title": (item.findtext("title") or "").removesuffix(f" - {source}"),
            "source": source,
            "url": item.findtext("link") or "",
        })
    return articles


async def gnews(company, start, end):
    def utc(day, clock):
        return datetime.combine(day, clock, IST).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    response = await fetch(GNEWS_URL, {
        "q": f'"{company}"', "lang": "en", "max": 10, "sortby": "relevance",
        "from": utc(start, time(0, 0)), "to": utc(end, time(23, 59, 59)),
        "apikey": os.environ["GNEWS_API_KEY"],
    })
    return [{
        "published": datetime.fromisoformat(a["publishedAt"].replace("Z", "+00:00")).astimezone(IST),
        "title": a["title"], "source": a["source"]["name"], "url": a["url"],
    } for a in response.json().get("articles", [])]


async def fetch(url, params):
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError as error:
        raise ToolError(f"Could not reach the news service ({type(error).__name__}). Try once more, then stop.")
    if response.status_code in (401, 403):
        raise ToolError("The news service refused the request. Tell the user to check GNEWS_API_KEY and its daily limit.")
    if response.status_code == 429:
        raise ToolError("News limit reached. Do not search again; use the articles you already have.")
    if response.status_code != 200:
        raise ToolError(f"The news service returned error {response.status_code}. Try once more, then stop.")
    return response


# ---------------------------------------------------------------- Small helpers

def parse_day(value):
    text = str(value).strip()
    for part, pattern in ((text[:10], "%Y-%m-%d"), (text[:11], "%d-%b-%Y"), (text[:10], "%d-%m-%Y"), (text[:8], "%Y%m%d")):
        try:
            return datetime.strptime(part, pattern).date()
        except ValueError:
            pass
    return None


def shorten(value, limit=400):
    text = value if isinstance(value, str) else json.dumps(value)
    return text[:limit]


def root_cause(error):
    while isinstance(error, BaseExceptionGroup):
        error = error.exceptions[0]
    return f"{type(error).__name__}: {error}"[:200]
