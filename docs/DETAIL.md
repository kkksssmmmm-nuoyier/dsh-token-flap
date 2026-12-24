# Token flip counter

Two split-flap token counters at the right of the session header:

| Card | Meaning | Source | Updates |
|---|---|---|---|
| This turn | **one question-and-answer round**: the sum of every model call since you sent the current message | the Host half folds the latest turn's usage from the session log (input + cache read + cache write + output) | at every settled step; resets when the next question starts |
| This chat | **the whole conversation on this page** | the host `tokenUsage` projection (same source as the composer usage pill) | at every settled step |

Both cards add a live estimate of the reply being generated, so the digits keep rolling while the model streams; the provider-reported usage replaces it at settlement.

## Display rules

- Below 10,000: plain integer (e.g. `8520`)
- From 10,000 up to 100,000,000: `xxxx.xx万` (e.g. `128.73万`, `5000.00万`); from 10^8: `x.xx亿`; from 10^12: `x.xx万亿`
- Digits within 4 positions flip through each intermediate card like a real split-flap unit; larger jumps flip straight to the target; while generating, the card border takes the brand colour and the status dot pulses
- Live estimate: about 0.6 token per CJK character and 0.3 per other character, coalesced every 80 ms; the tooltip marks it as an estimate
- Hover: the 万 / 亿 figure first, then the exact number and the input / cache read / cache write / output breakdown in parentheses
- Status dot: green = live, pulsing = generating, grey = waiting / offline; under 720 px the labels shrink to single characters

## Accounting

- A turn's usage is the sum of prompt (cache included) plus output over that turn's model calls, the same figure as the host's per-turn usage panel
- It resets when the next question starts and stays on screen after the turn ends
- The estimate may drift by a few dozen to a few hundred tokens until the step settles

## Customisation

`OPTIONS` at the top of `client.js`: `decimals`, `flipMs`, `showLabels`, `statusDot`, `liveEstimate`; copy in `TEXT`.
