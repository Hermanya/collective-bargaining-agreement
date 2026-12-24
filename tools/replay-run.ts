import { readdirSync, readFileSync } from "node:fs";
import { validateTrade } from "../src/validate.ts";

const dir = new URL("../data-raw/replay/", import.meta.url).pathname;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const d = JSON.parse(readFileSync(`${dir}/${file}`, "utf8"));
  const state = {
    constants: d.constants,
    date: d.date,
    teams: d.teams.map((t: any) => ({
      id: t.id,
      payroll: t.payrollBefore,
      hardCap: t.hardCap ?? null,
      rosterCount: t.rosterCountBefore,
      players: t.players ?? [],
      ...(t.picks ? { picks: t.picks } : {}),
      ...(t.tradeExceptions?.length ? { tradeExceptions: t.tradeExceptions } : {}),
      ...(t.draftRights?.length ? { draftRights: t.draftRights } : {}),
      ...(t.twoWayPlayers?.length ? { twoWayPlayers: t.twoWayPlayers } : {}),
      ...(t.cashSentThisSeason != null ? { cashSentThisSeason: t.cashSentThisSeason } : {}),
    })),
  };
  const trade = {
    sides: d.trade.sides,
    playerDestinations: d.trade.playerDestinations,
    pickMovements: d.trade.pickMovements ?? [],
    draftRightMovements: d.trade.draftRightMovements ?? [],
    signAndTrades: d.trade.signAndTrades ?? {},
  };
  const r = validateTrade(state as any, trade as any);
  console.log(`\n=== ${file} :: ${r.legal ? "LEGAL" : "ILLEGAL"}`);
  for (const v of r.violations) console.log(`  VIOLATION [${v.rule}] ${v.teamId}: ${v.detail}${v.shortfall !== undefined ? ` shortfall=${v.shortfall}` : ""}`);
  for (const w of r.warnings) console.log(`  warn [${w.rule}] ${w.teamId}: ${w.detail}`);
  for (const t of r.teams) console.log(`  ${t.teamId}: out ${t.outgoingSalary} in ${t.incomingSalary} max ${t.maxIncomingSalary} payroll ${t.payrollBefore}->${t.payrollAfter} roster->${t.rosterAfter} hardCapAfter=${t.hardCapAfter} TPEcreated=${t.createdTradeExceptions.map((e) => e.amount).join(",") || "-"}`);
}
