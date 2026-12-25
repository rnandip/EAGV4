// Central settings for the MVP. Everything India- or language-specific lives here.

export const REGION = 'IN';
export const UI_LANGUAGE = 'en-IN'; // language TMDB uses for titles and overviews

// The three languages this MVP serves (ISO 639-1 codes, as TMDB uses them).
export const LANGUAGES = [
  { code: 'te', label: 'Telugu' },
  { code: 'hi', label: 'Hindi' },
  { code: 'en', label: 'English' },
];

export const LANGUAGE_LABEL = Object.fromEntries(LANGUAGES.map((l) => [l.code, l.label]));

export const DEFAULT_SETTINGS = {
  tmdbKey: '',          // required: TMDB v3 API key or v4 read access token
  omdbKey: '',          // optional: IMDb rating, Rotten Tomatoes critics, Metacritic
  mdblistKey: '',       // optional: adds Rotten Tomatoes audience score and Letterboxd
  proxyUrl: '',         // optional: only if your ISP blocks TMDB (see README)
  languages: ['te', 'hi', 'en'],
  providerIds: [],      // empty = use the recommended major OTTs
  moviesPerLanguage: 40, // 20 per TMDB page
  lookbackDays: 180,    // only movies released in this window
  refreshHours: 6,
  // AI assistant (optional)
  aiModel: 'gemini-3.8-flash',
  geminiKey: '',
  groqKey: '',
  aiNative: false,        // false = schema in the prompt + our validation; true = provider's JSON-schema mode too
  geminiThinking: 'low',  // low | medium | high (Gemini 3.8 Flash does not accept "minimal")
};

// Used to pick sensible default OTTs from TMDB's India provider list.
export const MAJOR_OTT_PATTERNS = [
  /netflix/i,
  /prime video/i,
  /hotstar/i,
  /zee5/i,
  /sony ?liv/i,
  /^aha\b/i,
  /sun ?nxt/i,
  /etv ?win/i,
  /apple tv/i,
  /mx ?player/i,
  /lionsgate/i,
];
export const EXCLUDED_PROVIDER_PATTERNS = [/with ads/i, /channel/i, /kids/i, /amazon video/i];

// Streaming types that count as "on OTT" (rent and buy are left out).
export const MONETIZATION_TYPES = ['flatrate', 'free', 'ads'];

export const RATINGS_DAILY_CAP = 900;      // stay under the 1,000/day free tiers
export const RATINGS_MAX_PER_REFRESH = 150;
export const NEW_WINDOW_DAYS = 14;          // how long a title keeps its NEW tag
export const EARLY_VOTES_THRESHOLD = 500;   // IMDb votes below this = "early rating"
export const DETAILS_CONCURRENCY = 6;

// Verdict labels, from best to worst. A movie gets the first label whose minimum its score reaches.
// Scores are 0-100 (IMDb 7.8 = 78). See radarScore() in view.js for how the score is built.
export const VERDICTS = [
  { id: 'must', label: 'Must watch', min: 78 },
  { id: 'try', label: 'Worth a try', min: 68 },
  { id: 'timepass', label: 'Timepass', min: 58 },
  { id: 'skip', label: 'Skip', min: 0 },
];

export const VERDICT_RULES = {
  audienceShare: 0.6,       // audience 60%, critics 40% when both exist
  prior: 62,                // "average film" that few-vote ratings are pulled toward
  imdbMinVotes: 50,         // fewer IMDb votes than this are ignored
  imdbPriorWeight: 250,     // a rating with 250 votes is pulled halfway to the average
  tmdbMinVotes: 20,         // TMDB votes needed for a label
  tmdbMinVotesForSort: 10,  // TMDB votes needed to rank in "Audience rating"
  tmdbPriorWeight: 40,
};

export const TMDB_DIRECT_API = 'https://api.themoviedb.org/3';
export const TMDB_DIRECT_IMG = 'https://image.tmdb.org/t/p';

export const TMDB_NOTICE = 'This product uses the TMDB API but is not endorsed or certified by TMDB.';
