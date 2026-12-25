const SERVER = "http://127.0.0.1:8000";
const $ = (id) => document.getElementById(id);
let log = [];
let current; // the query block being filled
let toolBlocks = {};

// Build an element. Text is always set as text, never as HTML, because headlines come from the web.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  research($("question").value.trim());
});
document.querySelectorAll(".examples button").forEach((button) => {
  button.onclick = () => { $("question").value = button.textContent; $("form").requestSubmit(); };
});
$("copy").onclick = async () => {
  await navigator.clipboard.writeText(JSON.stringify(log, null, 2));
  $("copy").textContent = "Copied";
  setTimeout(() => { $("copy").textContent = "Copy log"; }, 1500);
};

async function research(question) {
  if ($("run").disabled) return;
  log = []; toolBlocks = {}; current = null;
  $("steps").replaceChildren();
  $("answer").hidden = true;
  $("chain").hidden = false;
  $("run").disabled = true;
  setStatus("Starting…");
  try {
    const response = await fetch(`${SERVER}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    if (!response.ok) throw new Error(`The server returned error ${response.status}.`);
    await readEvents(response.body);
    if (!["final", "error"].includes(log.at(-1)?.type)) setStatus("The run stopped early. Please try again.", true);
  } catch (error) {
    setStatus(error instanceof TypeError
      ? "Can't reach the agent. Start it with: python app.py (in the backend folder), then try again."
      : error.message, true);
  }
  $("run").disabled = false;
}

// The server sends one JSON object per line.
async function readEvents(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) { const event = JSON.parse(line); log.push(event); show[event.type](event); }
  }
}

function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").className = isError ? "error" : "";
}

const pretty = (value) => JSON.stringify(value, null, 2);

const show = {
  query({ number, history }) {
    setStatus(`Query ${number}: waiting for the model…`);
    const label = `History sent: ${history.length} messages`;
    current = el("li", { className: "query" },
      el("div", { className: "query-head" }, el("b", { textContent: `Query ${number}` }), el("span")),
      el("details", { className: "history" }, el("summary", { textContent: label }), el("pre", { textContent: pretty(history) })));
    $("steps").append(current);
  },
  reply({ provider, model, text }) {
    current.querySelector(".query-head span").textContent = `${provider}, ${model}`;
    if (text) current.append(el("p", { textContent: clean(text) }));
  },
  tool_call({ id, name, arguments: args }) {
    setStatus(`Running ${name}…`);
    let input = args;
    try { input = pretty(JSON.parse(args)); } catch { /* show it as it came */ }
    const block = el("details", {},
      el("summary", {}, el("code", { textContent: name }), el("small", { textContent: "Running…" })),
      el("h4", { textContent: "Input" }), el("pre", { textContent: input }));
    toolBlocks[id] = block;
    current.append(block);
  },
  tool_result({ id, result }) {
    const block = toolBlocks[id];
    block.querySelector("small").textContent = describe(result);
    block.classList.toggle("failed", Boolean(result.error));
    block.append(el("h4", { textContent: "Result" }), el("pre", { textContent: pretty(result) }));
  },
  error({ text }) { setStatus(text, true); },
  final({ text, symbol, prices, links }) {
    setStatus("");
    $("answer").hidden = false;
    $("title").textContent = symbol ? `${symbol}, last month` : "Answer";
    $("summary").textContent = clean(text);
    drawChart(prices, links);
    $("matches-title").hidden = !links.length;
    $("matches").replaceChildren(...links
      .sort((a, b) => Math.abs(b.change_pct) - Math.abs(a.change_pct) || a.trading_day.localeCompare(b.trading_day))
      .map(matchRow));
    $("answer").scrollIntoView({ block: "start" });
  },
};

function clean(text) { return text.replace(/\*\*/g, "").trim(); }

function describe(result) {
  if (result.error) return `Error: ${result.error}`;
  if (result.biggest_moves) return `${result.trading_days} trading days. Biggest move ${percent(result.biggest_moves[0].change_pct)}`;
  if (result.articles) return `${result.articles.length} articles found`;
  return `${result.linked.length} linked, ${result.skipped.length} skipped`;
}

function percent(value) { return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(2)}%`; }

function day(iso) {
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function matchRow(link) {
  const title = /^https?:\/\//.test(link.url)
    ? el("a", { href: link.url, target: "_blank", rel: "noopener noreferrer", textContent: link.title })
    : el("span", { textContent: link.title });
  const [date, clock] = link.published_ist.split(" ");
  const shifted = link.moved_because ? `. Counted on ${day(link.trading_day)}: ${link.moved_because}` : "";
  return el("li", {},
    el("div", {},
      el("div", { className: "change" }, el("i", { className: link.change_pct < 0 ? "down" : "up" }), percent(link.change_pct)),
      el("div", { className: "day", textContent: day(link.trading_day) })),
    el("div", {}, title,
      el("div", { className: "meta", textContent: `${link.source}, ${day(date)} ${clock}${shifted}` })));
}

// Bars: % change per trading day. A dot under a day means news was matched to it.
function drawChart(prices, links) {
  const figure = $("chart");
  figure.hidden = !prices.length;
  if (!prices.length) return;
  const W = 340, H = 150, left = 38, top = 8, plotH = 108, mid = top + plotH / 2;
  const biggest = Math.max(1, ...prices.map((p) => Math.abs(p.change_pct)));
  const slot = (W - left) / prices.length, width = Math.min(slot - 2, 18);
  const svg = (tag, attrs, ...children) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const key in attrs) node.setAttribute(key, attrs[key]);
    node.append(...children);
    return node;
  };
  const tip = el("div", { id: "tip", hidden: true });
  const axis = (value, y) => svg("text", { x: left - 6, y: y + 4, "text-anchor": "end" }, value);
  const chart = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "group", "aria-label": "Daily percent change" },
    axis(`+${biggest.toFixed(1)}%`, top + 4), axis("0", mid), axis(`−${biggest.toFixed(1)}%`, top + plotH - 4),
    svg("line", { class: "zero", x1: left, x2: W, y1: mid, y2: mid }));

  prices.forEach((price, i) => {
    const x = left + i * slot, center = x + slot / 2, up = price.change_pct >= 0;
    const h = Math.max(1, Math.abs(price.change_pct) / biggest * (plotH / 2));
    const r = Math.min(4, h, width / 2), x0 = center - width / 2, x1 = center + width / 2;
    const end = up ? mid - h : mid + h, s = up ? 1 : -1; // round only the outer end
    const news = links.filter((l) => l.trading_day === price.date).length;
    const label = `${day(price.date)}: ${percent(price.change_pct)}${news ? `, ${news} news` : ""}`;
    const bar = svg("g", { class: "bar", tabindex: 0, role: "img", "aria-label": label },
      svg("rect", { class: "hit", x, y: 0, width: slot, height: top + plotH + 14 }),
      svg("path", { class: up ? "up" : "down",
        d: `M${x0} ${mid}V${end + s * r}Q${x0} ${end} ${x0 + r} ${end}H${x1 - r}Q${x1} ${end} ${x1} ${end + s * r}V${mid}Z` }));
    if (news) bar.append(svg("circle", { class: "news-dot", cx: center, cy: top + plotH + 8, r: 3 }));
    const showTip = () => {
      tip.textContent = label;
      tip.hidden = false;
      const half = tip.offsetWidth / 2, full = figure.clientWidth;
      tip.style.left = `${Math.min(full - half, Math.max(half, center / W * full))}px`;
      tip.style.top = `${chart.getBoundingClientRect().top - figure.getBoundingClientRect().top - 26}px`;
    };
    bar.onmouseenter = bar.onfocus = showTip;
    bar.onmouseleave = bar.onblur = () => { tip.hidden = true; };
    chart.append(bar);
  });
  chart.append(svg("text", { x: left, y: H - 4 }, day(prices[0].date)),
    svg("text", { x: W, y: H - 4, "text-anchor": "end" }, day(prices.at(-1).date)));

  const key = (cls, text) => el("span", {}, el("i", { className: cls }), text);
  figure.replaceChildren(el("figcaption", { textContent: "Daily % change" }),
    el("div", { className: "key" }, key("up", "Rise"), key("down", "Fall"), key("dot", "News matched")), chart, tip);
}
