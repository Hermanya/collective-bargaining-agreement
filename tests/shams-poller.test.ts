import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error untyped zero-dep tool module
import { classifyShamsPost } from "../tools/shams-classifier.mjs";

// Fixtures are real @shamsbot.bsky.social mirror posts, Dec 2026.
const MATERIAL: [string, string][] = [
  [
    "trade",
    "BLOCKBUSTER: The Washington Wizards are trading 10-time NBA All-Star Anthony Davis to the Golden State Warriors for Draymond Green, Kristaps Porzingis, Moses Moody and an unprotected 2032 first-round pick, sources tell ESPN",
  ],
  [
    "extension",
    "BREAKING: New York Knicks All-Star Karl-Anthony Towns has agreed on a four-year, $220 million contract extension with the franchise through 2030-31, Jessica Holtz of CAA tells ESPN.",
  ],
  [
    "release",
    "DeMar DeRozan and the Denver Nuggets are parting ways via contract release, sources tell ESPN.",
  ],
  [
    "signing",
    "Sources: Gary Trent Jr. to sign with Blazers after agreeing to release from Bucks - via @ESPN App",
  ],
  [
    "major-injury",
    "Minnesota Timberwolves forward Jonathan Kuminga is expected to miss three to four weeks with a AC joint sprain in his right shoulder, sources tell ESPN.",
  ],
  [
    "major-injury",
    "Oklahoma City Thunder guard Ajay Mitchell has sustained a season-ending torn ACL and MCL in his left knee.",
  ],
];

const NOISE: string[] = [
  "Reporting for @SportsCenter on the Warriors-Wizards blockbuster Anthony Davis trade -- and what comes next for Draymond Green after 15 years in Golden State:",
  "🔁 Reposted @SportsCenter",
  "RT @FirstTake: @shamsbot.bsky.social gives more insight on Nike terminating their lifetime deal with Kevin Durant.",
  "NBA Christmas Day on ABC and ESPN starting at 12 pm ET:",
  "Lakers' Luka Doncic is out for Christmas Day against the Philadelphia 76ers due to a right quad contusion.",
  "Denver's DeMar DeRozan will be away from the Nuggets as both sides work through potentially parting ways, sources tell ESPN.",
  "Read @mcten's new piece on ESPN featuring Donte DiVincenzo and one of the fastest Achilles recoveries in NBA history",
  "LeBron James announces he is divesting his investment in youth basketball circuit Futures League. As expected, James remains with Nike.",
  "Just in: The Milwaukee Bucks have fired suspended general manager Jon Horst after 18 years with the organization, sources tell ESPN.",
];

test("shams classifier: transactions are material with category", () => {
  for (const [category, text] of MATERIAL) {
    const r = classifyShamsPost(text);
    assert.equal(r.material, true, text);
    assert.equal(r.category, category, text);
  }
});

test("shams classifier: promo/repost/rumour/one-game absence is noise", () => {
  for (const text of NOISE) {
    const r = classifyShamsPost(text);
    assert.equal(r.material, false, `${text} -> ${r.category}/${r.reason}`);
  }
});
