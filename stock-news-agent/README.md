# Why Did It Move?

A Chrome side-panel agent. Type an NSE stock; it finds the last month's big price moves and matches news to them.

## Set up (Python 3.11 or newer)

1. Open a terminal in the `backend` folder and install the packages:

       pip install -r requirements.txt

2. Copy `.env.example` to a new file named `.env`, then paste in your Gemini and Groq keys.
3. Test every live service:

       python check.py

4. Start the agent and leave the terminal open:

       python app.py

5. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.
6. Click the extension's icon, type a stock name and press **Research**.

## How it works

    Side panel  ->  app.py (agent loop)  ->  Gemini, or Groq if Gemini fails
                        |
                        +-- tools.py  ->  NSE's official MCP server (prices)
                                      ->  Google News feed, or GNews with a key (news)

Every query to the model carries the full history: question, replies, tool calls and tool results.
The panel shows each query, the exact history sent, and every tool's input and result.

| Tool | Job |
|---|---|
| `get_price_moves` | Daily closes from NSE, with each day's % change calculated in Python |
| `search_stock_news` | Headlines between two dates |
| `link_news_to_prices` | Matches news to the right trading day, including weekends, holidays and news after 3:30 pm |

The links, dates and percentages in the results list come straight from the tools. The model writes only the summary.

## If check.py shows FAIL

- **NSE prices:** the raw reply is printed below the error. NSE may have changed its format; adjust `read_bars` in `tools.py`.
- **Gemini or Groq, error 401 or 403:** the key is wrong or missing in `.env`.
- **Gemini or Groq, error 404:** the model was retired. Set a new `GEMINI_MODEL` or `GROQ_MODEL` in `.env`.
- **Error 429:** a free limit was reached. Wait a minute, or try tomorrow if it is the daily limit.

## Limits

- NSE prices are end-of-day and not adjusted for splits or bonus issues.
- News that coincides with a move did not necessarily cause it. This is not investment advice.
- NSE offers this data for information and learning, not for commercial products.
