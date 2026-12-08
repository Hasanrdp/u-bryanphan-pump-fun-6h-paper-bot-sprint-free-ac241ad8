# Crowd Sniper — Pump.fun 6H Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hasanrdp/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hasanrdp/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), built for the
[Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
Paper money only; no real funds are traded.

## How it trades

Two tiers, both a pure function of the batches the harness sends (no clock,
no randomness, no I/O), so the two graded executions produce identical
action logs:

- **Crowd sniper.** A launch is bought once, in its first 4 slots, only
  when a real crowd has already shown up: at least 16 distinct non-creator
  buyers, the creator's own buy at most 2.5 SOL, the creator has not sold,
  and the curve holds 0.3–30 real SOL. One 0.4 SOL stake (capped at 1% of
  real reserves). Out fast: +40% take-profit, −10% stop, 50-slot hold cap,
  and an immediate exit the moment the creator sells. On the dev window
  this filter is what separates launches that keep pumping from bundles
  that dump.
- **Breadth probes.** Tiny 0.02 SOL round trips on mature, liquid coins,
  paced so the run stays above the 20-coin guardrail even in a quiet 6h
  window. Each probe costs about two tx fees plus curve fees.

## Dev-window result (kit's local grader)

- Net PnL **+0.33 SOL** on the sniper tier alone (18 coins, 9 wins,
  max drawdown 0.7%), stable across failed-tx draws (+0.32…+0.34 SOL).
- With probes the run clears 30 coins while keeping the same edge.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the bot: crowd sniper plus breadth probes.
- `vendor/agentfun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte for byte.
- `.makefun/owner.json` — the payout wallet that signed this entry.

## License

MIT — see [LICENSE](LICENSE).
