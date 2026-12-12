`background.svg` is the macOS install window art (720 × 440 pt, drawn around the `dmg.contents` icon centres in `electron-builder.yml`); after editing it, run `node build/dmg/render.mjs` to rewrite `build/background.png` and `build/background@2x.png`.

It is deliberately plain: one mid-tone field and an arrow. Finder writes the two names in black in Light appearance and in white in Dark, so the colour behind them must stay near relative luminance 0.18 for both to read.
