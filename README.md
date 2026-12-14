# Mature Flow Ignition — Pump.fun 6H Paper Sprint bot

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jinan86/pumpfun-6h-sprint-dec14/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jinan86/pumpfun-6h-sprint-dec14/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 14) on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2):
a deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper capital, max 5 open positions, ranked by net PnL after fees
on a future 6-hour window). Paper money only — no real funds are traded.

## Strategy

Chasing a young coin's vertical first leg — or buying a deep pullback
inside it — systematically pays the bonding curve's worst prices plus
roughly 2.5% of round-trip fees, and most of those coins never come back.
The entries that hold up are boring by comparison: a coin that has already
survived a while with real SOL in its curve, where buy flow suddenly
dominates sell flow again without turning into a frenzy. The bot is built
around that observation, in two tiers.

**Quality tier** — mature-coin flow ignition, properly sized:

- Real SOL reserve 15–72 SOL (real liquidity, clear of the completion zone),
  age at least 4,500 slots, at least 40 trades.
- Buy flow at least 75% of the last 150 slots' SOL volume, on 0.8–4.5 SOL
  of flow (dominant, but not a frenzy), from at least 2 buyers, no single
  buyer above 85% of buy volume.
- Trend over the last 300 slots between −2% and +80%, price within 15% of
  its recent peak: ignition near the highs, not a falling knife.
- Size targets 0.5 SOL, capped by the harness's 1%-of-real-reserve order
  cap and by a fraction of free cash.
- Exits: take profit +30%, stop −13%, trailing stop (arms at +15% peak
  gain, exits on 10% giveback), time stop at 1,500 slots unless up 4%+,
  hard hold cap 4,500 slots, plus a flow-collapse exit when sellers
  overwhelm buyers several-fold on an already-losing trade.

**Breadth tier** — guardrail insurance, deliberately small:

The guardrail needs a ≥0.01 SOL round trip on at least 20 distinct coins
inside the 6-hour final window, and quality ignitions alone are too rare
to promise that. So a second tier runs beside it: looser filters (real
reserve ≥2 SOL, buy share ≥58%, flow 0.4–6 SOL), ~0.022 SOL per coin,
fast exits (take profit +12%, stop −7%, time stop 350 slots), at most
four of the five position slots. Its expected cost is a small, bounded
premium for guardrail coverage.

**Pace guard:** the bot aims for 34 distinct coins over a 6-hour window.
While ahead of that pace, breadth stays strict (coins at least 1,500 slots
old, so it cannot cannibalise future quality entries by buying them
young); when it falls behind pace, breadth loosens to younger coins until
the pace recovers.

**One shot per coin, ever.** Re-entering a coin that already stopped the
bot out was revenge trading, not edge, and it starves the distinct-coin
count. Estimated exit values come from constant-product curve math on the
latest reserves, net of sell-side fees, versus position cost.

## Determinism

The bot is a pure function of the hello/batch stream: no clock, no
randomness, no network, no environment. Candidate ranking ties break by
mint address, so the two graded executions emit byte-identical orders.

## Layout

- `main.ts` — entrypoint; wires the strategy to the SDK shim.
- `strategy.ts` — the `MatureFlowIgnition` strategy described above.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim,
  copied byte-identical from the competition kit.
- `.makefun/owner.json` — make.fun claim file.
- `LICENSE` — MIT.
