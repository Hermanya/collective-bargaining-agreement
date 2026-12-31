// Materiality classifier for the Bluesky Shams mirror
// (@shamsbot.bsky.social). Herman, Dec 30, 2026: "I like the bluesky
// shams idea" — Shams posts hours before the league transaction posts,
// and the AT Protocol feed is open/public, so the mirror is the
// breaking-news trigger layer for snapshot freshness.
//
// A material post is a TRIGGER, never data: it means "verify against
// official/public sources, then refresh if confirmed". Rumours,
// promos, reposts and one-game absences are noise.
//
// Categories: trade | signing | extension | release | major-injury.

const PROMO = [
  /^reporting for\b/i,
  /^rt @/i,
  /^🔁\s*reposted\b/i,
  /\bon (abc|espn|nba today|sportscenter)\b.*\b(starting|tonight|at \d)/i,
  /^read @/i,
  /\bstatement from\b.*\bvia the national basketball players association\b/i,
];

// Rumour/discussion language: interesting, not a transaction.
const RUMOUR =
  /\b(discussing|exploring|talks|open to|listening to offers|shopping|expected to pursue|interest in|monitoring|working through potentially|potentially parting)\b/i;

const RULES = [
  [
    "trade",
    /\b(are trading|is trading|has traded|have traded|traded to|trade to send|sending .+ to the|acquiring .+ from|have acquired|has acquired|agreed to a trade|deal to acquire)\b/i,
  ],
  [
    "extension",
    /\b(contract extension|extension with|agreed on a .{0,40}extension|signs? .{0,30}extension|max extension|supermax)\b/i,
  ],
  [
    "signing",
    /\b(agreed to sign|to sign with|signing with|signs with|has signed|have signed|intends? to sign|signing a|agreed on a .{0,30}contract with)\b/i,
  ],
  [
    "release",
    /\b(parting ways via contract release|agreed to (a )?(release|buyout)|buyout|waived|waiving|contract release|release from|released by|to release)\b/i,
  ],
  [
    "major-injury",
    /\b(season-ending|out for the season|torn (acl|mcl|achilles)|ruptured achilles|undergo surgery|will undergo|arthroscopic|sidelined for an extended|miss (three|four|five|six|seven|eight|\d+)( to (three|four|five|six|seven|eight|\d+))? (weeks|months)|fractured|broken (bone|foot|hand|wrist|ankle|leg|arm)|cleared .* fitness to play panel)\b/i,
  ],
];

/**
 * Classify one mirror post's text.
 * Returns { material, category|null, reason }.
 */
export function classifyShamsPost(text) {
  const t = String(text ?? "").trim();
  if (!t) return { material: false, category: null, reason: "empty" };
  for (const re of PROMO) {
    if (re.test(t))
      return { material: false, category: null, reason: "promo/repost" };
  }
  for (const [category, re] of RULES) {
    if (re.test(t)) {
      // A rumour verb downgrades a would-be transaction to noise,
      // unless the post also carries a hard "sources tell/agreed"
      // confirmation marker.
      if (
        RUMOUR.test(t) &&
        !/\b(sources tell|agreed|breaking|blockbuster)\b/i.test(t)
      ) {
        return { material: false, category: null, reason: "rumour" };
      }
      return { material: true, category, reason: `matched ${category}` };
    }
  }
  return { material: false, category: null, reason: "no transaction signal" };
}
