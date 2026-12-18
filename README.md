# YTTV Auto-Mute

![Status: Experimental](https://img.shields.io/badge/status-experimental-orange) ![Type: Userscript](https://img.shields.io/badge/type-userscript-blue) ![License: MIT](https://img.shields.io/badge/license-MIT-green)

[Install userscript](https://raw.githubusercontent.com/HouseofTyrell/YTTV-CNBC-AutoMute/main/youtubetv-auto-mute.user.js) · [View source](youtubetv-auto-mute.user.js)

> ⚠️ **Experimental:** This script relies on YouTube TV’s DOM structure and live-caption format. YouTube TV can change these at any time, which may break detection until the script is updated. If it stops muting correctly, see [Troubleshooting](#troubleshooting).

A Tampermonkey/Greasemonkey userscript that automatically mutes advertisements on YouTube TV using signal-aggregation confidence scoring.

## Quick start

Install the script using the link above, open YouTube TV, and enable closed captions in the player. The script can hide the text while continuing to read it. It runs on YouTube TV across channels and is tuned for CNBC.

**Start muted** is off by default. Open the gear, select **General → Start muted on page load**, then **Save & Apply**. On your next page load, the script holds manual mute through channel changes. Click the speaker to resume automatic detection. The current ad may still be muted. A native mute that was already active stays under your control.

### Upgrading from v4.5.2

Keep only one copy enabled. Existing detection, display and ramp preferences carry over. The tuning toolbar, console debugging, continuous caption history and periodic diagnostic downloads default to off in v5. Re-enable them under **Tuning** as needed. Previously saved logs remain available. [Rollback source](https://github.com/HouseofTyrell/YTTV-CNBC-AutoMute/tree/backup/v4.5.2-before-v5) preserves the old version. If you reinstall it, disable automatic updates for that copy to stay on v4.

## Installation

### Prerequisites

- A userscript manager extension:
  - [Tampermonkey](https://www.tampermonkey.net/) (Chrome, Firefox, Edge, Safari)
  - [Greasemonkey](https://www.greasespot.net/) (Firefox)
  - [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Firefox, Edge)

### Install Steps

1. Install a userscript manager in your browser
2. Click on `youtubetv-auto-mute.user.js` in this repository
3. Click the "Raw" button to view the raw script
4. Your userscript manager should prompt you to install it
5. Confirm the installation
6. Navigate to [tv.youtube.com](https://tv.youtube.com) and the script will activate automatically

Alternatively, you can copy the entire script content and create a new userscript in your manager.

## Controls

| Control | Action |
| --- | --- |
| Speaker | Toggle manual mute while detection continues |
| Gear or Ctrl+Shift+S | Open settings |
| Ctrl+M | Pause or resume automation. Manual mute remains independent. |
| Ctrl+Shift+F | Correct the automatic decision and record feedback |
| Ctrl+Shift+T | Start or stop a tuning session |
| Ctrl+D | Download saved caption history, if enabled |

**General** contains playback, caption visibility and correction controls. **Display** controls the heads-up display and threshold. **Timing** and **Phrases** hold advanced settings. **Tuning** contains diagnostics, logs, import, export and reset.

## Detection and audio

The score starts at 50. The default threshold is 65. Strong individual signals can trigger a mute. The score is a heuristic and the decision also depends on recent playback history.

- The four states are program, suspected ad, commercial and suspected return. A player ad marker takes priority over captions. An explicit break cue takes priority over a generic teaser.
- The current caption and a window of five recent captions share one set of observation counters. Repeated polls and appended text do not add program votes. Strong return phrases can release audio immediately. The default quorum uses three distinct program lines and a 350 ms debounce.
- Strong ad evidence can hold mute for 45 seconds. A frozen cue cannot renew that timer indefinitely. Missing captions alone cannot trigger mute before the script has seen captions. A 15-second startup grace period and 2.5-second loss gate apply. Isolated loss reaches the default threshold after about 5.8 seconds. After 15 seconds of missing or unchanged text the script stops trusting captions and lets any existing lock expire.
- If the script muted the player it restores the original volume, including quiet levels. Fresh installations fade in over 800 ms. Set the ramp to zero for immediate return. A native unmute temporarily overrides automation for eight seconds by default.
- A recent automatic mute can carry over for up to 30 seconds on a same-tab reload of the same URL. Start muted is independent of this protection.

## Tuning and privacy

Select **Tuning → Start tuning** for a five-minute session. **Correct** changes the decision, **Soft Flag** records a mistake without changing playback, and **+1 Min** extends the session. Stop to review the summary and optionally add feedback or download JSON. The toolbar hides when the session ends unless pinned.

**Use exact caption matches from my corrections** is optional. The script checks the last 200 feedback entries for a matching v5 correction of 32–200 characters, ignoring case and spacing. A prior missed ad adds 20 points. A prior false mute subtracts 20 and can confirm program content. Explicit player ad markers still win. Clear the feedback log to forget these examples.

Flags and diagnostic exports may include caption text, timestamps, viewing URLs and signal details. Review files before sharing. Passive logging downloads reports every 15 minutes and attempts a final download on unload. Caption history is a separate option. Clearing stored settings does not delete downloaded files.

## Detection reference

### Ad-Leaning Signals (positive weight)

| Signal | Weight | Description |
|--------|--------|-------------|
| DOM Ad Showing | +45 | `.ad-showing` class on video player |
| Hard Phrase | +40 | Pharma disclaimers, paid programming, strong ad markers |
| Break Cue | +38 | "we'll be right back", "stay with us" |
| Case Shift → Ad | +28 | ALL CAPS captions transition to mixed case |
| Brand Detected | +4 or +12 | Known advertiser brands (suppressed during guest intros) |
| Ad Context | +10 | "sponsored by", "call now" |
| URL/Phone | +10 | URLs or phone numbers in caption text |
| Caption gap return | +8 | Brief boost following a gap of at least one second |
| Testimonial | +12 | Mixed-case bottom captions after a qualifying loss |
| Caption Bottomed | +10 | Captions positioned at bottom of screen |
| CTA Detected | +8 | "apply now", "enroll", "sign up" |
| Offer Detected | +8 | "$0 premium", "limited time", pricing language |
| Imperative Voice | +8 | Imperative verbs + "you/your" pronouns (requires verb) |
| Short Punchy Lines | +6 | Average caption line length < 50 chars |
| Caps Heavy | +6 | High caps ratio in mixed-case context |
| Price Mention | +5 | Dollar amounts (dampened during program) |
| Caption Loss | +25 max | Captions disappear (common at ad break boundaries) |
| Text Features | varies | Caps, punctuation density, price patterns (capped at +12 during program) |
| Punct Heavy | +4 | Exclamation and question marks |

### Program-Leaning Signals (negative weight)

| Signal | Weight | Description |
|--------|--------|-------------|
| Program Allow | -45 | "earnings", "breaking news", CNBC show names (suppressed when brand also detected) |
| Return from Break | -42 | "welcome back to squawk", "and we are back" |
| Case Shift → Program | -28 | Mixed case captions transition to ALL CAPS (halved when ad signals present) |
| Anchor Name | -28 | 33 CNBC anchors (Sara Eisen, Jim Cramer, etc.) |
| Guest Intro | -22 | Editorial brand discussion context |
| Segment Name | -18 | "lightning round", "final trades", etc. |
| Speaker Marker | -15 | `>>` in captions (CNBC speaker change) |
| Conversational | -12 | Third-person pronouns + analytical/financial terms |

## Verification

Run the synthetic playback suite with Node.js 22 or newer.

```sh
npm install --no-save --package-lock=false jsdom@26
node tests/playback.cjs
```

The suite exercises a simulated player and clock. For a live evaluation, compare audible ad seconds per break, muted program seconds per hour, return latency and unwanted toggles against manually labeled viewing sessions. See the [historical tuning notes](docs/tuning-runbook.md) for earlier failure patterns. Automated boundaries are predictions.

## Troubleshooting

If detection is inactive, check that captions update in YouTube TV with **Hide captions** off. Enable the display to inspect the reason and score. If audio stays muted, check the manual speaker button and native player mute. Use **Correct** when an automatic decision is wrong. Changing the threshold affects both missed ads and false mutes.

## License

MIT — see [LICENSE](LICENSE).

## Contributing

Found an issue or want to improve detection? This is an open userscript - feel free to:
- Fork and modify
- Share improved phrase lists
- Submit feedback logs to help tune signal weights
- Report detection patterns that need adjustment

## Credits

Developed for CNBC and financial news viewers on YouTube TV. Optimized for financial news ad patterns including Medicare/benefits, pharma, and financial services advertisements.

---

**Current script version**: 5.0.0
