# Fonts

Static instances used only by server-rendered images (`next/og` can't read variable fonts) and by
`scripts/wordmark.py`. The site itself loads the variable fonts through `next/font/google`.

| File | Source | Instance | License |
|---|---|---|---|
| BodoniModa-Display-500.ttf | Bodoni Moda (indestructible-type) | opsz 96, wght 500 | SIL OFL 1.1 (`OFL-BodoniModa.txt`) |
| BodoniModa-Display-Italic-500.ttf | Bodoni Moda Italic | opsz 96, wght 500 | SIL OFL 1.1 |
| BodoniModa-Text-640.ttf | Bodoni Moda | opsz 14, wght 640 | SIL OFL 1.1 |
| InstrumentSans-500.ttf | Instrument Sans (Instrument) | wdth 100, wght 500 | SIL OFL 1.1 (`OFL-InstrumentSans.txt`) |
| FragmentMono-Regular.ttf | Fragment Mono (Wei Huang, URW) | — | SIL OFL 1.1 (`OFL-FragmentMono.txt`) |

Instances were cut with `fontTools.varLib.instancer` from the files in google/fonts.
