# Moximix DJ

A free DJ mixing app for Windows: two decks, a real mixer, sampler pads,
effects, recording and a full music library. Built with Electron and the
Web Audio API. No accounts, no ads, no subscriptions.

Developer: **Ashish Kumar**

## Download

Grab the latest build from
[Releases](https://github.com/ashishkumar49827/moximix-dj/releases):

- **Moximix-DJ-Setup.exe** - installer (Start menu shortcut, uninstaller)
- **Moximix-DJ-Portable.exe** - single file, runs from anywhere, nothing to install

## Features

### Decks
- Two decks with spinning platters - drag the platter to scratch (vinyl mode)
- Waveform overview with beat grid, cue marker, hotcues and loop shading; click to seek
- Play, cue (press-and-hold preview), sync, reverse, brake/spin-up
- Pitch slider with bend buttons; click TEMPO to cycle ±8 / ±16 / ±50 %
- Beat loops (1/2 to 16 beats), manual loop in/out, reloop
- Automatic BPM detection; tap the BPM box to set it by hand
- Automatic musical key detection (shown in the library Key column)
- Drag and drop tracks from the library onto a deck

### Mixer
- Per-deck gain, 3-band EQ (high/mid/low) and filter knob
- VU meters per deck and master
- Crossfader with smooth / scratch / cut curves
- AUTO FADE: automatically mixes into the next track (2-16 s fade)
- Cue (pre-listen) per deck; headphone output on a second sound device,
  or SPLIT mode: master on left, cue on right (mono splitter cable)
- Master limiter with adjustable release, volume boost, ReplayGain

### Effects
- Per-deck FX button: echo (beat-synced), flanger, reverb
  (right-click the FX button to pick the effect and mix amount)
- Master 10-band equalizer with presets (flat, bass, vocal, dance, rock, treble)

### Sampler
- 8 pads with trigger / loop / gate modes
- Load any audio file or record straight from the mix
- Per-pad volume and trim editor
- Pad kit is saved between sessions

### Recording
- Record your mix to WebM or WAV
- Optional auto-stop after N minutes
- Mixes land in `Music\DiscDj Recordings`; play, locate or delete them in-app

### Online music
- Search YouTube Music from the Online Music section (search box + Enter), no local files needed
- Results load straight onto a deck: the track is downloaded and cached for full waveform, scratch, loops, BPM and key analysis
- Loaded online songs stay in your library, playlists, queue, favorites and history

### Library
- Scans your folders (MP3, M4A/AAC, FLAC, OGG, WAV, ...)
- Reads tags and album art; search, sort, reverse
- Star ratings, favorites, most played, recent history
- Playlists, play queue, folder browser
- Play-all and shuffle-all with one click
- Everything is saved the moment it changes - you never lose history

### Other
- 5 color themes (orange, aqua, lime, pink, purple)
- Keep-screen-on option for long sets
- Keyboard shortcuts: Q/W/E deck A cue/play/sync, O/P/[ deck B,
  arrows = crossfader, 1/2 load selected track, 3-0 sampler pads, B pause both

## Build from source

Requires Node.js 20+:

```
npm install
npm start        # run the app
npm run dist     # build installer + portable exe into dist/
```

Windows builds run on GitHub Actions (see `.github/workflows/build.yml`)
and are published to the `latest` release automatically.

## License

GPL-3.0. See LICENSE.
