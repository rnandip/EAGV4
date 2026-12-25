"""Run this once before the demo: python check.py  It tests each live service on its own."""
import asyncio
import os
from datetime import datetime, timedelta

from app import PROVIDERS, post
from tools import IST, Session, call_nse, get_price_moves, search_stock_news, shorten


async def check(name, job):
    try:
        print(f"OK    {name}: {await job}")
    except Exception as error:
        print(f"FAIL  {name}: {error}")


async def prices():
    try:
        r = await get_price_moves(Session(), "INFY")
    except Exception:
        raw = await call_nse("get_stock_history", {"symbol": "INFY", "months": 2, "endDate": "today"})
        print("      NSE raw reply:", shorten(raw, 800))
        raise
    return f"{r['trading_days']} trading days, latest {r['to']}"


async def news():
    today = datetime.now(IST).date()
    r = await search_stock_news(Session(), "Infosys", str(today - timedelta(days=7)), str(today))
    return f"{len(r['articles'])} articles, first: {r['articles'][0]['title']}"


async def llm(provider):
    if not os.getenv(provider["key"]):
        raise RuntimeError(f"{provider['key']} is missing from .env")
    status, reply, _ = await post(provider, [{"role": "user", "content": "Reply with the word ready."}], False)
    if status != 200:
        raise RuntimeError(reply)
    return provider["model"]


async def main():
    await check("NSE prices", prices())
    await check("News", news())
    for provider in PROVIDERS:
        await check(provider["name"], llm(provider))

asyncio.run(main())
