# YTTV Auto-Mute

![Status: Experimental](https://img.shields.io/badge/status-experimental-orange) ![Type: Userscript](https://img.shields.io/badge/type-userscript-blue) ![License: MIT](https://img.shields.io/badge/license-MIT-green)

[Install userscript](https://raw.githubusercontent.com/HouseofTyrell/YTTV-CNBC-AutoMute/main/youtubetv-auto-mute.user.js) · [View source](youtubetv-auto-mute.user.js)

> ⚠️ **Experimental:** This script relies on YouTube TV’s DOM structure and live-caption format. YouTube TV can change these at any time, which may break detection until the script is updated. If it stops muting correctly, see [Troubleshooting](#troubleshooting).

A Tampermonkey/Greasemonkey userscript that automatically mutes advertisements on YouTube TV using signal-aggregation confidence scoring.

## CNBC Hybrid (v5.9.1)

On CNBC, **Live · Hybrid** keeps the 5.9.0 combination of Guarded starts and 4.5.2 returns. Player markers and recognized repeats still mute immediately. Other starts must persist for 250 ms, or two seconds for conversational captions scoring at most five points above the effective threshold. This filters brief dips in show audio.

For 30 seconds after a player marker ends, a fresh speaker cue can also restore sound. Without a speaker cue, two fresh caption updates one to six seconds apart can do the same. Sales cues or unavailable captions reset the pair. A new direct ad signal cancels the return check. A clean caption inside an unmarked ad can still release early. Explicit corrections and restored mutes keep their Guarded protection.

This release also recognizes Bloomberg and Bloomberg TV+ 4K as Bloomberg TV and hardens manual mute during player swaps. See the manual mute section for local repair counts.

Leave your threshold as it is. Hybrid runs even with shadow reporting off. To return to 5.8.0 on CNBC, uncheck **CNBC Hybrid** in **Settings → General** and save. Existing opt-outs from Guarded stay in effect. The userscript name, pairing and manual mute controls are unchanged.

## Guarded playback

**Guarded** runs by default on TNT and supplies the commercial starts for CNBC Hybrid. On TNT it respects the existing Conservative and Break Start switches. Other channels and unidentified watches keep Break Hold 15s. Manual mute, start muted and native audio overrides still take priority.

- Leave the saved threshold in place. Guarded uses the Conservative threshold, five points above your setting, capped at 100.
- The player’s direct ad indicators and recognized repeat openings can mute immediately. Explicit ad phrases and break cues bypass the new wait. Other score-based starts need 500 ms of sustained evidence. A short testimonial with only caption position, gap and text formatting cues cannot start a mute by itself.
- On TNT only, if caption loss is the sole signal at the start of a possible mute and the last 40 seconds include at least 12 rolling caption updates, Guarded waits up to 10 seconds from the first qualifying score. A direct marker still mutes immediately. Ads with no clue other than missing captions can be missed.
- In addition to ordinary program returns, after 15 seconds of an ad lock and three seconds clear of sales or player cues, the detector can release on two distinct play-by-play cues within 10 seconds or two consecutive conversational speaker lines within eight seconds with rolling captions. It skips the extra 15-second hold after a return.
- For rollback, clear **Settings → General → Guard against short mutes on CNBC and TNT** and save. You keep your pairing and threshold. This restores Break Hold 15s on CNBC and your previous TNT configuration.

The tuning summary shows **Live · Guarded** when active. Compare the **Production** row against **Break Start** on TNT and **Break Hold 15s** on CNBC. Those previous decisions keep running in shadow on the same samples. Guarded runs with shadow testing off too.

## Offline backtesting

Install the new userscript and refresh YouTube TV. On an already paired browser with shadow mode enabled, **Settings → Tuning → Send numeric signals and timing for offline backtesting when paired** defaults on. The Tuning summary shows when recording is active. Turning this setting off and saving discards unsent traces. Updating preserves the pairing and saved threshold.

Every detector check records its timing, weighted signal IDs, caption availability and gap, play-by-play and player indicators, rolling caption count, effective score and threshold, lock and votes, reason code, predictions, tuning state and audio override flags. The browser records passive and manually muted playback too. It sends no caption text, fingerprint hashes, titles, URLs, audio or video in the trace. Like existing reports, recordings identify the canonical channel and the paired server groups them by device. A random session ID and sequence join adjacent packets. A pause, seek, channel or player change, missing packet or gap over 2.5 seconds breaks continuity.

Use **Flag only** when possible to label an error while leaving live playback unchanged. **Mute ad** and **Unmute show** still work. Click **Missed cutout** after the sound returns. A flag points to the exact decision before feedback, including the last muted sample for a delayed cutout. A click labels one moment. Unflagged time provides duration and interruption counts without implying success. Earlier summaries cannot reconstruct a timeline.

### Running a comparison

Collector upgrades require both **analysis/nightly.py** and **analysis/replay.py** in the same directory. Update the collector first. The combined overnight report includes an offline backtest. For the last two hours on the VM, run the following read-only command.

```sh
python3 -I ~/.local/lib/yttv/nightly.py backtest --hours 2
```

The default window is 24 hours. The nightly job prunes decision traces older than seven days. Summaries and flag snapshots retain their existing 31-day policy. Reports persist. Traces use the existing encrypted LAN connection and a separate queue capped at 128 packets with a 24-hour retry limit. Closing a tab, a network outage or a very busy session may leave gaps. A delayed or missing trace never counts as a matched flag.

Each device and channel gets 14 recorded predictions and 64 experimental rules. CNBC Hybrid also records Guarded as a fifteenth prediction and, from 5.9.1 onward, the original Hybrid as a sixteenth. Compare ad and show matches separately. The grid tries scores 60, 65, 70 and 75, waits of zero or 0.9 seconds and holds of zero, 6, 15 or 30 seconds after qualifying evidence. The supported rule requires an additional sales cue for a score-based start. Both rules honor direct player markers, explicit break or ad phrases and paired sales/contact cues immediately. A return phrase or fresh play-by-play without sales cues can end a simulated hold. Each rule tracks its own timer.

These simulations recombine observed numeric weights. They cannot recover new words, rerun arbitrary caption rules, or completely remove the effects of earlier corrections on the original signal weights. The simulated score starts at 50 and omits the correction signal and browser lock floor. It is distinct from the saved live threshold. The report gives ad and show matches equal weight when ranking, excludes missing, conflicting and forced-override labels, and leaves passive time unscored. When both periods contain at least two examples of each class, later flags are reserved for evaluation with a two-minute gap. Sparse results are exploratory. Changes are never applied automatically.

### Viewer experience

The report lists interruptions in order of priority, with local timestamps. Each mode gets separate percentages for the linked flags, show flags kept audible, ads caught at the flag and complete player markers muted within two seconds. The last percentage includes mutes already in progress. These samples cannot establish satisfaction or estimate the accuracy of an entire broadcast.

| Priority | What to review |
|---|---|
| High | Unmute show, Mute ad, a reported cutout or wrong decision, missed marker, or a delay or reopening over five seconds |
| Medium | More than two and up to five seconds to mute, or a reopening lasting up to five seconds |
| Minor | A positive delay of up to two seconds before muting |

With replay enabled, a trusted native player control restoring audio that the script muted sends one numeric flag on the next sample. It gets high priority for review. The content remains unlabeled unless you explicitly flag it. Ordinary volume changes, passive mute holds and automatic player resets do not supply show labels. The report calls out slow releases separately because the end of a player marker can precede the real program return.

### Commercial timing and show interruptions

The command and combined nightly report measure **detector decisions**. Predictions are available even when you hold the player muted. They cannot measure speaker volume or the delay between a decision and actual audio playback.

| Metric | What counts |
|---|---|
| Detection | A complete player-marked interval with some predicted mute time. A mute already in progress is noted separately. |
| First mute | Delay from the first marked sample to a mute. Zero means the first sample was already muted. Misses have no delay. |
| Coverage | Percentage and duration of marked time muted, weighted by elapsed milliseconds. |
| Early returns | Intervals with an unmute after the first hit, number of reopenings, and predicted audible seconds before the marker ends. |
| Release | Time from marker end to the first play decision for modes still muted at the boundary. Another marker, a gap, or a recording ending first gives only a lower bound. |
| False mutes | Muted show flags over linked show flags, distinct mute episodes touching those flags, and lengths of episodes with both ends observed. A show flag confirms one moment. The full episode can include ads. |

Times show median and maximum over observed outcomes. Missing evidence appears as a dash. Partial markers at stream boundaries are excluded. A player marker can cover just part of an ad and is itself an input to some detectors. The marker ending does not confirm the program has returned. Check the separate flag table for missed unmarked ads, and avoid interpreting high marker coverage as overall accuracy. Duplicate timestamps contribute no extra time. Neither a missing packet nor a session or channel change can extend an interval.

## TNT controls and earlier playback settings

With Guarded off, TNT uses **Break Start** on top of **Conservative** by default. Conservative adds five points to the saved threshold (65 becomes 70, capped at 100) and skips the extra 15-second wait.

If you are watching TNT and the tuning controls show **Use TNT**, click it to identify the current watch. **Unpin TNT** restores automatic detection. The selection also clears on a new watch or reload. When Break Start is enabled, the same player on the same watch can retain its last confirmed TNT label through up to ten minutes of missing metadata. A conflicting channel, a different watch or a new player container ends the fallback.

To return to Conservative alone, clear **Settings → General → Add Break Start to Conservative on TNT** and save. Clearing **Use Conservative on TNT** disables all TNT features and restores Break Hold 15s. The live detector works without the server. **Tuning → Shadow results and overnight reports** shows the identified channel, live mode and effective threshold.

### How Break Start works

- It mutes while the current player signals an ad interruption or shows a recognized ad control such as **Skip ad**. It ignores ordinary captions and hidden controls.
- After a missed ad, click **Mute ad** to correct playback or **Flag only** to leave audio alone. With shadow testing enabled, it saves up to eight seconds of recent caption fingerprints after scoring the flag. On first upgrade it can also use the flagged caption from the last day's identified TNT misses if the local fingerprints still carry an ad label.
- A repeat requires three distinct six-word fragments from one prior flag in the same order within four seconds, on the same channel, at least two minutes later. A match can add up to 12 seconds of mute time. Specific program cues can end it earlier. Conservative continues independently. A new ad without a player cue or matching captions can still get through.
- Up to 128 openings are kept locally for matching for 30 days. **Forget fingerprints** clears them. A show correction or a **Missed cutout** report can retire an incorrect match. Captions and fingerprints stay on the device.

Update the collector before installing v5.9.1. Hybrid summaries carry `hybridLive` and flags use `liveMode: hybrid`. In CNBC trace versions 3 and 4, prediction bit 0 is the live decision and bit 14 is Guarded 5.8.0. Version 4 adds Hybrid 5.9.0 in bit 15. The replay report separates the versions.

On paired CNBC Hybrid clients with backtesting enabled, version 4 also samples six yes/no observations once a second. Flag bits 18 through 23 record the expected player container, known ad controls, another player with an ad class, an inactive selected video, a second playing video and whether an ad control has a layout box. These observations help diagnose missing player markers. They never trigger audio changes. No labels, captions, URLs, screenshots or media are sent.

Guarded summaries carry `guardedLive` and flags record `liveMode`. Guarded traces use protocol version 2 and the production bit. Earlier modes keep the version 1 layout. The comparison report separates Guarded sessions by device and channel so that earlier production behavior stays out of the Guarded results. Break Start's extra time refers to its own baseline, Conservative on TNT with the default settings and Break Hold 15s on CNBC. Player markers can miss unmarked ads and cannot confirm an accurate program return.

## Shadow testing and overnight reports

**Ad Evidence (v5.5.1)** runs only in shadow. It follows the live mode on each channel and can predict extra mute time for up to 12 seconds after new commercial evidence. The player audio and Missed cutout button always follow the live decision. A speaker change, a caption gap, low captions or a sponsor name alone cannot start the extra mute.

In **Tuning → Recent flags**, check the Ad Evidence row for the reason and remaining time. Its score and threshold come from the live detector. The shadow makes a separate decision when it finds one of these cues.

| Reason | Evidence |
|---|---|
| AD_REPEAT | A match against previously learned commercial fingerprints |
| AD_TERMS | A strong commercial phrase such as “terms apply” |
| AD_PAIR | Two different cue types within eight seconds from brand, call to action, offer and contact details. At least one must be an offer or contact details. |

The shadow checks fresh captions. Repeated polling and unchanged cues in a growing caption cannot renew the timer. Specific play-by-play phrases, recognized program or return cues, show corrections and interruptions clear the extra prediction. Dialogue alone does not cancel it.

Keep flagging audible ads with **Mute ad** or **Flag only**. The snapshot records the prediction before feedback. In the v5.5.1 comparison, disagreement for Ad Evidence means extra predicted mute time. The report also counts extra intervals that start and those that finish within three seconds, including early returns the shadow would have delayed. These counts help assess the risk of commentary cutouts. They cannot establish whether the extra time contained ads. Earlier clients have separate comparisons.

**Settings → Tuning → Shadow results and overnight reports** shows the session totals. Local shadow testing is enabled by default. The first three candidates reuse the production signals and score, then track their own lock, votes and decisions. Aggressive lowers the threshold by five points, conservative raises it by five, and adaptive adds 20 points on a repeat fingerprint. Only production controls audio. No settings are promoted automatically.

**Missed cutout (v5.4.8)** stays visible beside the timer and in **General** while tuning. Gray means there’s nothing to flag. When an unreported automatic mute ends, the button turns orange and shows the mute duration. Click within 60 seconds if you missed part of the show, including a late return from ads. The button turns gray again after you flag it or the window closes. Keep shadow testing on. Pairing and detection settings carry over.

If YouTube TV restores the sound before the detector releases, you can now flag the cutout right away. The timer starts when the script observes audio returning. The script must have muted an audible player on the same identified channel. A recent native audio gesture, a simultaneous volume change, a silent player or an interruption rules out this recovery. The player does not always identify who initiated an unmute. Only click if you missed show audio.

The button follows audio changes made by the script, including mutes that start when a temporary unmute expires. A brief player replacement, buffering interruption or seek event can preserve an in-progress mute. Playback must resume on the same identified channel and watch page within 2.5 seconds of the last valid sample, with the script still controlling the mute. A jump in playback position on the same player, a pause or a manual audio change cancels recovery. Manual holds and previously reported mutes remain excluded.

For a recovered interval, each shadow’s last prediction carries through the brief gap to estimate mute duration. The three-second counter still requires continuous playback samples. Recovery leaves audio decisions and the 60-second feedback window unchanged.

Encrypted summaries count all opportunities in `cutoutOffers`. The `cutoutPlayerReturns` counter shows how many of those occurred when the player restored audio first. Summaries also include readiness at batch creation (`cutoutReady`), recovery count (`cutoutResumes`) and skipped predictions (`cutoutSkips`). When a predicted mute ends without an opportunity, the report lists its end time, estimated wall-clock duration, device, channel and the condition that blocked it. The reason describes what the script observed. No raw captions or viewing URLs are included. Only explicit feedback supplies labels.

**Break Hold 15s** starts muting when [v5.2.0](https://github.com/HouseofTyrell/YTTV-CNBC-AutoMute/tree/bac2d1ae3d41666668af0de48a19b4ac76ae5e39) does. When v5.2.0 would release, Break Hold waits up to 15 seconds for confirmation. An explicit return, a recognized show correction or a program quorum releases immediately. Two distinct program captions without conflicting ad cues also release the hold. **Unmute show** cancels the wait. Channel changes and playback interruptions reset the hold.

**Commentary Guard** follows Break Hold 15s by default, including on TNT. Once Adaptive Sports recognizes recent rolling commentary, this shadow ignores caption loss alone for the first 10 seconds of a gap before starting a new mute. It still honors player ad markers, commercial evidence and existing locks. It keeps its own decision history and 15-second hold when it disagrees. Only production changes playback. A genuine ad with missing captions as its only clue could be heard longer under this rule.

In **Recent flags**, COMMENTARY_GAP means the shadow predicted play during the gap. COMMENTARY_RETURN means it predicted play once captions resumed while Break Hold 15s still predicted mute. The session summary and nightly report count complete production mute predictions lasting three seconds or less and how many the shadow would have avoided entirely. Interruptions and manual corrections discard unfinished intervals. These counts measure decisions, not audible dropouts or verified errors. Use **Flag only** during a false mute or **Unmute show** to correct it and record the prediction. The v5.4.3 table compares all eleven modes on matching uploads.

**Adaptive Sports** was added in v5.4.2. It watches caption changes about once per second on any channel, including local ABC affiliates. It needs at least 12 rolling updates in 40 seconds to establish a commentary pattern. If rolling stops for over 10 seconds, a fresh replacement with at least two replacements in the past 12 seconds predicts a break. The pattern expires after 60 seconds without a rolling update. Missing captions alone cannot start a mute. The first rolling update ends a predicted break, with a hard limit of four minutes. Playback interruptions, seeks and channel changes clear the history.

To test, leave CC and shadow mode enabled, select **Passive** when you start watching and use **Flag only** for an incorrect production decision. Use **Mute ad** or **Unmute show** to correct playback too. In **Recent flags**, the sports score counts rolling updates out of the 12 needed to establish commentary. A lock shows the remaining safety timeout. Flags never change this shadow's decision. Its predictions stay separate from the fingerprint-based Adaptive shadow. The v5.4.2 report compares all ten modes on the same uploads. Update the collector before the userscript. Earlier uploads and existing pairing remain compatible.

**Confirmed Break** is a shadow only. After a scored ad correction or ad-only flag, it predicts mute for up to 90 seconds, even if production would start playing. Each new ad label restarts the timer after its snapshot is recorded. A show label, clear return phrase, learned show correction or two distinct program captions within eight seconds end the extra hold. The two captions can include named anchors, segments, recognized program phrases or football cues such as “third and 7” and “line of scrimmage.” Speaker changes and conversational tone alone never qualify. Conflicting ad signals clear the pending vote. Playback gaps and channel changes reset the comparison.

Once the extra hold ends, this shadow follows production. It never unmutes ahead of production or changes the player. Check **Recent flags** for remaining time and votes. The overnight v5.4.1 table compares only uploads with all nine modes. Disagreement for Confirmed Break measures extra predicted mute time. Compare it with both ad and show flags to evaluate the trade-off.

**v5.2.0** runs as a shadow using the detector decision before that wait. The 6s and 30s shadows start their timers from the same decision. **v5.1.6** continues scoring independently. All modes see the same player and caption observations.

The session display and overnight report count gaps bridged and delayed releases. A gap is bridged when v5.2.0 would mute again before the timer expires. Delay is relative to v5.2.0. Disagreement is relative to production. Use flags to distinguish skipped commercials from missed programming. The overnight report separates v5.2 and v5.3 comparisons so earlier uploads retain their original modes.

The script stores up to 4,096 local hashes of six-word caption fragments for 30 days. Two overlapping matches can recognize a repeated caption despite punctuation or line-boundary changes. Sources include the active player's ad marker, a strong ad phrase with supporting commercial evidence, and your flags. Automatic examples wait two minutes before matching. A correction marking a show as program blocks those fragments. **Forget fingerprints** clears this library. The optional exact-caption correction feature remains separate and can affect production if enabled.

### Pair each viewing browser

1. Keep the report VM and viewing device on the same LAN. Use a userscript manager that supports GM storage and GM_xmlhttpRequest. Approve the local network grant when updating.
2. Open the private file `~/.local/share/yttv/pairing.txt` on the report VM. Copy its contents into **Pair or disconnect overnight reports**. Keep this key out of GitHub, issue reports and settings exports.
3. Check for **Received by server**. **Send summary now** retries immediately. Enter a blank key to disconnect. Use one active viewing tab per browser profile to avoid overlapping counts or competing uploads.

### Separate reports for multiple PCs

The collector groups encrypted uploads by the LAN address it sees. It stores a pseudonymous source ID derived with a private random key in `source.key`. Reports and the database omit raw addresses. Keep this key on the VM across upgrades. Optionally map a source ID to a short display name in `sources.json` beside the database, for example `{"0123456789abcdef":"Gaming PC"}`. Names may contain letters, numbers, spaces, periods, underscores and hyphens.

The combined `latest.md` links to dated reports for each source with separate activity, manual hold, mode comparisons and individual flags. Concurrent playback contributes time for each PC. Older uploads without a source remain unassigned. No threshold changes or fingerprint transfers happen automatically.

These are device groupings on a direct LAN. A new DHCP address splits history, a reused address can change which PC a label represents and devices behind a shared proxy can appear together. A PC switching programs keeps the same source label.

### Automatic channel reporting

Version 5.4 adds a channel label to each encrypted playback batch and flag. Open **Settings → Tuning → Shadow results and overnight reports** to see the current label. **Auto** checks player network labels, logos and media metadata against a fixed list of network names. It also recognizes selected local affiliates and exact network segments in the tab title. Missing, unsupported or ambiguous labels fall back to **Unknown**. You can select a channel for the current watch if detection misses. The override clears on a new watch or reload.

The collector accepts only known channel names. Page titles, raw metadata, captions and URLs stay local. Channel changes split pending playback totals and queued flags retain their original channel. Detection runs about once per second and again at feedback time. The identified channel also controls the TNT settings. The overnight summary links to per-channel reports across devices as well as per-device reports. Older uploads remain under Unknown.

Version 5.1.2 adds script manual hold and the video element’s muted property at batch creation (1 on, 0 off, -1 for no player). These values cannot show system or tab volume. Each encrypted summary includes sampled playback milliseconds under manual hold, separate correction and flag-only counts, and the combined number of flags while held. Older uploads remain valid with status unknown. Use **Send summary now** for an immediate snapshot.

Every minute, paired browsers encrypt aggregate durations, prediction changes, matches and flag agreement counts with AES-GCM. Batches also carry an ID and timestamp. Captions, viewing URLs, the key and fingerprint hashes stay in the browser or on the paired devices. Offline retries keep at most 288 batches and expire after 24 hours. Closing the tab may lose the last partial minute.

The [VM service files](analysis/systemd) assume a dedicated private address on a /24 LAN, port 8769, Python 3 with cryptography, and a user systemd manager. The collector and userscript endpoint must match if moved. Keep the port off the public internet. The report runs at 02:00 America/Denver and summarizes the preceding local day ending at 02:00, by batch end time. Reports are in `~/.local/share/yttv/reports/latest.md` and dated Markdown files. Raw summary batches expire after 31 days. Late uploads can miss an already generated report.

**Reading the results** — Disagreement measures how often a candidate would change the production decision. A flag records a selected error in production, so flag agreement alone cannot measure overall ad accuracy. Compare candidates against independently labeled breaks before changing thresholds. The [v5.0 baseline](https://github.com/HouseofTyrell/YTTV-CNBC-AutoMute/tree/b47b969fc855edb0ba695e01f26d86f3c85e9f45) is available for rollback.

## Individual flags

With shadow mode on, open **Tuning → Recent flags** to compare the last ten snapshots. Live flags capture each mode's prediction immediately before feedback. A check means the prediction matched the label inferred from the button you pressed. For a missed ad, mute matches. For a show muted by mistake, play matches. The score appears before the threshold. A player marker, return phrase or existing lock can override the score. The displayed cue weights come from production. The v5.1.6 shadow scores the same input using its own history. Each mode has its own decision history, and Adaptive may add a fingerprint bonus.

**Missed cutout** labels only the final muted sample as show audio. Prediction age is measured at release. Recent flags and the overnight report show when the mute ended and how many seconds each mode would have muted during that interval. Zero means it would have kept playing throughout. A mode can play at the end but still have muted earlier. An entire commercial break is never labeled as show audio from one click.

Paired browsers also queue each snapshot for encrypted upload shortly after the click. The overnight report includes an Individual flags section by click time, with the label, feedback type, review state, manual or automatic audio controls, player mute, prediction age, decision reasons, lock time, votes and weighted cues. Paused playback or predictions older than three seconds are unscored. This information is independent of the aggregate uploads, which are grouped by batch time. Earlier totals cannot be expanded into individual flags.

Snapshot packets omit captions, matched text, URLs and fingerprint hashes. The existing local feedback export still includes caption context. Raw server records expire after 31 days. Dated Markdown reports persist until removed.

## Updating and watching muted

Update the installed script in place in the same browser profile. Its manager name deliberately retains the v5.1.0 suffix so the existing pairing and preferences stay under the same identity. Check the version field or settings header for the actual release. Reinstalling, changing profiles, disconnecting or clearing all script storage can require pairing again. The key is excluded from settings exports.

Use the **script speaker** to hold mute until you click that same button again. This survives player resets and same-tab reloads. Use Start muted for new tabs. YouTube TV’s own mute control does not enable this lock. During the hold, shadow decisions and paired aggregate uploads continue while video plays. The tuning summary reports the share of snapshots predicted to be ads. The JSON also records manual hold and the underlying reason. Paused video does not generate playback samples.

## Quick start

Install the script using the link above, open YouTube TV, and enable closed captions in the player. The script can hide the text while continuing to read it. It runs on YouTube TV across channels and is tuned for CNBC.

During a manual hold, the script mutes the audio and video elements in this tab and sets their volume to zero. This protects against a player clearing just the mute flag during an ad or player swap. Releasing the hold restores the saved volume and leaves previously muted media muted. The main player resumes automatic detection. Other tabs keep their own controls.

Under **Settings → Tuning → Shadow results and overnight reports**, **Manual mute repairs in this tab** counts resets of mute, volume or both while held. The counters stay in this tab and reset on reload. A reset of both properties at once can still expose a short burst before the browser delivers an event. The counters measure repairs and cannot prove what reached the speakers.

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
| Ctrl+Shift+F | Mute ad or Unmute show and record a correction |
| Alt+Shift+F | Flag only, leaving audio unchanged |
| Ctrl+Shift+T | Start or stop a tuning session |
| Ctrl+D | Download saved caption history, if enabled |

**General** contains playback, caption visibility and correction controls. **Display** controls the heads-up display and threshold. **Timing** and **Phrases** hold advanced settings. **Tuning** contains diagnostics, logs, import, export and reset.

## Detection and audio

The score starts at 50. The default threshold is 65. Strong individual signals can trigger a mute. The score is a heuristic and the decision also depends on recent playback history.

- The four states are program, suspected ad, commercial and suspected return. A player ad marker takes priority over captions. An explicit break cue takes priority over a generic teaser.
- The current caption and a window of five recent captions share one set of observation counters. Repeated polls and appended text do not add program votes. Strong return phrases can release audio immediately. The default quorum uses three distinct program lines and a 350 ms debounce.
- The standard ad lock defaults to 45 seconds. **Mute ad** or **Mark ad** sets a lock of at least 90 seconds. **Flag only** leaves it unchanged. During a lock, a fresh return phrase or a learned show correction can release immediately. Otherwise look for two compatible program cues together or two distinct program lines within eight seconds. **Unmute show** still takes effect immediately outside manual hold. A frozen cue cannot renew that timer indefinitely. Missing captions alone cannot trigger mute before the script has seen captions. A 15-second startup grace period and 2.5-second loss gate apply. Isolated loss reaches the default threshold after about 5.8 seconds. After 15 seconds of missing or unchanged text the script stops trusting captions. For an established ad, the script can stay muted up to 15 seconds past the lock deadline. Caption loss alone cannot start or renew this extension. Break Hold 15s can add up to 15 more seconds after that extension expires.
- If the script muted the player it restores the original volume, including quiet levels. Fresh installations fade in over 800 ms. Set the ramp to zero for immediate return. During an active ad lock, the script reasserts its own mute if the player resets it. Outside manual hold, an unmute following a recognized player volume control or M key temporarily overrides automation for eight seconds by default. Unrecognized shortcuts may be treated as player resets.
- A recent automatic mute can carry over for up to 30 seconds on a same-tab reload of the same URL. Start muted is independent of this protection.

## Tuning and privacy

Enable **Tuning → Show correction and flag buttons over video** to keep the toolbar visible during normal viewing. Its feedback controls also appear under General. No timed session is required.

- **Mute ad / Unmute show** records a correction and switches automatic playback. During manual hold or paused automation the button reads **Mark ad / Mark show** and leaves your audio setting in place.
- **Flag only** records the opposite of the current automatic prediction without changing audio or the ad lock. Hover to see which error will be recorded.
- **Missed cutout** records a soft flag once per eligible mute. It leaves playback, locks and fingerprints unchanged. A new mute, channel change or seek clears the previous opportunity. Manual holds, native mutes, paused automation and mutes already flagged or corrected are excluded.

The **Passive** button starts a 30-minute active tuning window. Saving feedback also starts or renews it. The green **Tuning** countdown returns to Passive after 30 minutes without feedback. Click it to end early. A page reload starts passive. Automatic decisions, mute changes and scoring activity cannot renew this window. Manual mute stays independent.

The paired overnight report separates active, passive and unknown playback. It includes a second comparison table limited to active time. Both tables describe predictions. Unflagged playback is never a verified correct prediction. The timer is a proxy for attention, not proof of continuous viewing.

Select **Tuning → Start recording** for a five-minute diagnostic session. This also starts active tuning. The recording can end independently of the countdown. **Stop recording** and **+1 Min** appear on the second row only while recording. Stop to review the summary and optionally add feedback or download JSON.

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

[Playback regression](https://github.com/HouseofTyrell/YTTV-CNBC-AutoMute/actions/workflows/playback.yml) runs on pushes, pull requests and manual dispatch. For a local run use Node.js 24 and Python 3.10+ in a virtual environment.

```sh
npm ci --ignore-scripts
python3 -m pip install 'cryptography>=42,<49'
npm test
```

The suite exercises a simulated player and clock. For a live evaluation, compare audible ad seconds per break, muted program seconds per hour, return latency and unwanted toggles against manually labeled viewing sessions. See the [historical tuning notes](docs/tuning-runbook.md) for earlier failure patterns. Automated boundaries are predictions.

## Troubleshooting

If detection is inactive, check that captions update in YouTube TV with **Hide captions** off. Enable the display to inspect the reason and score. If audio stays muted, check the manual speaker button and native player mute. Use the correction button when an automatic decision is wrong. Changing the threshold affects both missed ads and false mutes.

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

**Current script version**: 5.4.3
