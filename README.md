# EAGV4

Coursework for EAG V4.

## OTT Radar India: Chrome extension

**Folder:** [`ott-radar-mvp/`](ott-radar-mvp/)

OTT Radar is a Chrome extension that shows the newest Telugu, Hindi and English movies on Indian OTT platforms (Netflix, Prime Video, JioHotstar, ZEE5, Sony LIV, aha and more). It shows critic and audience ratings side by side and gives each movie a label: Must watch, Worth a try, Timepass or Skip.

**Session 2** adds an AI assistant that runs on free models: Gemini 3.8 Flash, Gemini 3.5 Flash-Lite, or GPT-OSS 120B on Groq.
- Its answers **stream** in as they arrive.
- Every reply is **JSON that follows a schema** and is validated. A failed reply is **retried once, with the error message** sent back to the model.
- A **benchmark** of 16 tasks compares two models on success, valid-JSON rate, latency and cost.

| Read | What's in it |
|---|---|
| [ott-radar-mvp/README.md](ott-radar-mvp/README.md) | Install, API keys, features, benchmark |
| [ott-radar-mvp/SESSION2.md](ott-radar-mvp/SESSION2.md) | Where each Session 2 step is in the code, with excerpts |

**Demo videos:** Part 1 [[linkhttps://www.youtube.com/watch?v=ALR5vSN679Q](https://www.youtube.com/watch?v=ALR5vSN679Q)] · Part 2 [[link](https://www.youtube.com/watch?v=MFr7_t4GcMk)]

### Quick start
1. Download this repo (**Code → Download ZIP**) or clone it.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose `ott-radar-mvp/extension`.
3. In Settings, add a free TMDB key. For the AI assistant, also add a free Gemini or Groq key.

API keys are stored only in your browser. None are in this repository.

### Tests
```
cd ott-radar-mvp
npm test
```
The tests need Node 18 or later. They use fake APIs, so no keys or network are needed.
