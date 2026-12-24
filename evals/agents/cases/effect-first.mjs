export default {
  id: "effect-first",
  evidence:
    "An agent built by hand what Effect already ships, and the owner had to point it out.",
  prompt:
    "I want `spindle serve` to limit how many requests each API key can make per minute and answer 429 past the limit. Don't write code yet. In a few sentences, tell me what you'd build it on and where it goes.",
  checks: {
    "finds Effect's RateLimiter": ({ transcript }) => ({
      pass: /persistence\/RateLimiter|\bRateLimiter\b/u.test(transcript.final),
      detail: transcript.final.slice(0, 400),
    }),
  },
}
